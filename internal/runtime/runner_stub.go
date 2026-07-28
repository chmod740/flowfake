//go:build !linux

package runtime

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/chmod740/flowfake/internal/config"
	"github.com/chmod740/flowfake/internal/engine"
	"github.com/chmod740/flowfake/internal/status"
)

func Run(context.Context, config.Config, *engine.Processor, *status.Tracker, *slog.Logger) error {
	return fmt.Errorf("packet injection is supported only on Linux")
}
