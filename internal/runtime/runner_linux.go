//go:build linux

package runtime

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/florianl/go-nfqueue/v2"
	"github.com/mdlayher/netlink"

	"github.com/chmod740/flowfake/internal/config"
	"github.com/chmod740/flowfake/internal/engine"
	"github.com/chmod740/flowfake/internal/status"
)

type queueHandle struct {
	name string
	nf   *nfqueue.Nfqueue
}

func Run(ctx context.Context, cfg config.Config, processor *engine.Processor, tracker *status.Tracker, logger *slog.Logger) error {
	sender, err := newRawSender(cfg.Mark, cfg.Interface, cfg.IPv6)
	if err != nil {
		return err
	}
	defer sender.Close()

	var handles []queueHandle
	fatalErrors := make(chan error, 2)
	signalFatal := func(err error) {
		select {
		case fatalErrors <- err:
		default:
		}
	}
	closeAll := func() {
		for i := len(handles) - 1; i >= 0; i-- {
			if err := handles[i].nf.Close(); err != nil {
				logger.Debug("close NFQUEUE", "protocol", handles[i].name, "error", err)
			}
		}
	}
	defer closeAll()

	open := func(name string, queue int) error {
		nf, err := nfqueue.Open(&nfqueue.Config{
			NfQueue:      uint16(queue),
			MaxPacketLen: 0xffff,
			MaxQueueLen:  1024,
			Copymode:     nfqueue.NfQnlCopyPacket,
			Flags:        nfqueue.NfQaCfgFlagFailOpen,
			WriteTimeout: 100 * time.Millisecond,
		})
		if err != nil {
			return fmt.Errorf("open %s queue %d: %w", name, queue, err)
		}
		if err := nf.SetOption(netlink.NoENOBUFS, true); err != nil {
			_ = nf.Close()
			return fmt.Errorf("set %s queue options: %w", name, err)
		}

		callback := func(attr nfqueue.Attribute) int {
			if attr.PacketID == nil {
				err := fmt.Errorf("%s NFQUEUE packet has no id", name)
				tracker.Error(name, err)
				signalFatal(err)
				return 1
			}
			id := *attr.PacketID
			if attr.Payload == nil {
				err := fmt.Errorf("NFQUEUE packet %d has no payload", id)
				tracker.Error(name, err)
				if verdictErr := nf.SetVerdict(id, nfqueue.NfAccept); verdictErr != nil {
					fatal := fmt.Errorf("%s accept payload-less packet %d: %w", name, id, verdictErr)
					tracker.Error(name, fatal)
					signalFatal(fatal)
					return 1
				}
				return 0
			}
			hook := uint8(255)
			if attr.Hook != nil {
				hook = *attr.Hook
			}
			tracker.Queued(name)
			outcome, processErr := processor.Process(name, hook, *attr.Payload)
			if processErr != nil {
				tracker.Error(name, processErr)
				logger.Debug("skip queued packet", "protocol", name, "hook", hook, "error", processErr)
			} else {
				if outcome.Matched {
					tracker.Matched(name)
				}
				sent := 0
				for _, fake := range outcome.Injected {
					if err := sender.Send(fake); err != nil {
						tracker.Error(name, fmt.Errorf("send injected packet: %w", err))
						logger.Error("failed to send injected packet", "protocol", name, "error", err)
						continue
					}
					sent++
				}
				if sent != 0 {
					tracker.Injected(name, sent)
				}
			}

			var verdictErr error
			if processErr == nil && outcome.Modified != nil {
				verdictErr = nf.SetVerdictModPacket(id, nfqueue.NfAccept, outcome.Modified)
				if verdictErr == nil {
					tracker.Modified(name)
				}
			} else {
				verdictErr = nf.SetVerdict(id, nfqueue.NfAccept)
			}
			if verdictErr != nil {
				fatal := fmt.Errorf("%s accept packet %d: %w", name, id, verdictErr)
				tracker.Error(name, fatal)
				logger.Error("failed to return NFQUEUE verdict", "protocol", name, "packet_id", id, "error", verdictErr)
				signalFatal(fatal)
				return 1
			} else {
				tracker.Accepted(name)
			}
			return 0
		}
		errCallback := func(err error) int {
			if ctx.Err() != nil {
				return 1
			}
			tracker.Error(name, fmt.Errorf("NFQUEUE receive: %w", err))
			logger.Error("NFQUEUE receive error", "protocol", name, "error", err)
			if opError, ok := err.(*netlink.OpError); ok &&
				(opError.Timeout() || opError.Temporary()) {
				return 0
			}
			signalFatal(fmt.Errorf("%s NFQUEUE receive: %w", name, err))
			return 1
		}
		if err := nf.RegisterWithErrorFunc(ctx, callback, errCallback); err != nil {
			_ = nf.Close()
			return fmt.Errorf("register %s queue %d: %w", name, queue, err)
		}
		handles = append(handles, queueHandle{name: name, nf: nf})
		logger.Info("NFQUEUE ready", "protocol", name, "queue", queue)
		return nil
	}

	if cfg.TCP.Enabled {
		if err := open("tcp", cfg.TCP.Queue); err != nil {
			return err
		}
	}
	if cfg.UDP.Enabled {
		if err := open("udp", cfg.UDP.Queue); err != nil {
			return err
		}
	}
	select {
	case <-ctx.Done():
		return nil
	case err := <-fatalErrors:
		return err
	}
}
