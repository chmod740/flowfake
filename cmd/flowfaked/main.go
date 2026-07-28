package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/chmod740/flowfake/internal/config"
	"github.com/chmod740/flowfake/internal/engine"
	flowruntime "github.com/chmod740/flowfake/internal/runtime"
	"github.com/chmod740/flowfake/internal/status"
)

var (
	version   = "dev"
	commit    = "unknown"
	buildDate = "unknown"
)

func main() {
	os.Exit(run())
}

func run() int {
	var (
		configFile string
		checkOnly  bool
		showVer    bool
	)
	flag.StringVar(&configFile, "config", "/var/run/flowfake/config.json", "JSON configuration file")
	flag.BoolVar(&checkOnly, "check", false, "validate configuration and payloads, then exit")
	flag.BoolVar(&showVer, "version", false, "print version and exit")
	flag.Parse()

	if showVer {
		fmt.Printf("flowfaked %s (commit %s, built %s)\n", version, commit, buildDate)
		return 0
	}
	cfg, err := config.Load(configFile)
	if err != nil {
		fmt.Fprintln(os.Stderr, "flowfaked:", err)
		return 2
	}
	processor, err := engine.New(cfg)
	if err != nil {
		fmt.Fprintln(os.Stderr, "flowfaked:", err)
		return 2
	}
	if checkOnly {
		fmt.Println("configuration OK")
		return 0
	}

	level := new(slog.LevelVar)
	switch cfg.LogLevel {
	case "debug":
		level.Set(slog.LevelDebug)
	case "warn":
		level.Set(slog.LevelWarn)
	case "error":
		level.Set(slog.LevelError)
	default:
		level.Set(slog.LevelInfo)
	}
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
	tracker := status.New(version, cfg.Interface, cfg.Mark)
	if err := tracker.Write(cfg.StatusFile, true); err != nil {
		logger.Error("write initial status", "error", err)
		return 1
	}
	defer func() {
		if err := tracker.Write(cfg.StatusFile, false); err != nil {
			logger.Error("write final status", "error", err)
		}
	}()

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	statusDone := make(chan struct{})
	go func() {
		defer close(statusDone)
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if err := tracker.Write(cfg.StatusFile, true); err != nil {
					logger.Error("write status", "error", err)
				}
			}
		}
	}()

	logger.Info("FlowFake starting",
		"version", version,
		"tcp", cfg.TCP.Enabled,
		"udp", cfg.UDP.Enabled,
		"mark", fmt.Sprintf("0x%08x", cfg.Mark),
	)
	err = flowruntime.Run(ctx, cfg, processor, tracker, logger)
	cancel()
	<-statusDone
	if err != nil {
		logger.Error("FlowFake stopped with error", "error", err)
		return 1
	}
	logger.Info("FlowFake stopped")
	return 0
}
