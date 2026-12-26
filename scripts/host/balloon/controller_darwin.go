//go:build darwin && !no_vz

package vz

import (
	"context"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/Code-Hex/vz/v3"
	"github.com/lima-vm/lima/v2/pkg/limatype"
	"github.com/sirupsen/logrus"
)

const elasticName = "codex-vmapi"

func readElastic(ctx context.Context, dir string) (elasticSample, error) {
	probe, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	// Use the per-instance SSH configuration and Lima's existing multiplexed connection.
	cmd := exec.CommandContext(probe, "/usr/bin/ssh", "-nT", "-F", filepath.Join(dir, "ssh.config"),
		"-o", "BatchMode=yes", "-o", "ConnectTimeout=2", "lima-"+elasticName,
		`grep '^MemAvailable:' /proc/meminfo; grep -E '^(balloon_inflate|balloon_deflate|oom_kill) ' /proc/vmstat; grep '^some ' /proc/pressure/memory`)
	cmd.WaitDelay = time.Second
	raw, err := cmd.Output()
	if err != nil {
		return elasticSample{}, err
	}
	return parseElastic(string(raw))
}

// This goroutine belongs to the VM owner, not to the shell that invoked start.
func runElastic(ctx context.Context, inst *limatype.Instance, vm *vz.VirtualMachine) {
	if inst.Name != elasticName {
		return
	}
	devices := vm.MemoryBalloonDevices()
	if len(devices) != 1 {
		return
	}
	b := vz.AsVirtioTraditionalMemoryBalloonDevice(devices[0])
	if b == nil {
		return
	}
	initial := b.GetTargetVirtualMachineMemorySize()
	const gib = 1 << 30
	if initial < 8*gib || initial > 24*gib || initial%gib != 0 {
		return
	}
	limit := int64(initial / gib)
	p := elasticPolicy{target: limit, limit: limit}
	logrus.Infof("[vm2api-balloon] enabled limit=%dGiB floor=6GiB", limit)
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	failures := 0
	first := true
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s, err := readElastic(ctx, inst.Dir)
			if ctx.Err() != nil || vm.State() != vz.VirtualMachineStateRunning {
				return
			}
			previous := p.target
			if err != nil {
				failures++
				p.idle = time.Time{}
				if failures < 2 {
					continue
				}
				if failures == 2 {
					logrus.Warn("[vm2api-balloon] measurement unavailable; restore full capacity")
				}
				p.target = limit
			} else {
				if first || failures >= 2 {
					logrus.Infof("[vm2api-balloon] sampling available=%dMiB", s.available)
					first = false
				}
				failures = 0
				p.next(time.Now(), s)
			}
			if previous != p.target {
				b.SetTargetVirtualMachineMemorySize(uint64(p.target) * gib)
				logrus.Infof("[vm2api-balloon] target=%dGiB available=%dMiB returned=%dMiB stall=%.2f", p.target, s.available, s.returned, s.stall)
			}
		}
	}
}
