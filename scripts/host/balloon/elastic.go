package vz

import (
	"errors"
	"math"
	"strconv"
	"strings"
	"time"
)

// Use MemAvailable, not MemFree or MemTotal. Linux can count ballooned pages
// in MemTotal; the virtio counters are in 4096-byte units even on arm64.
type elasticSample struct {
	available, returned, oom int64
	stall                    float64
}

func parseElastic(raw string) (elasticSample, error) {
	invalid := errors.New("invalid Linux memory counters")
	fields := map[string]string{}
	for _, line := range strings.Split(raw, "\n") {
		parts := strings.Fields(line)
		if len(parts) >= 2 {
			fields[parts[0]] = parts[1]
		}
	}
	var n [4]int64
	for i, k := range []string{"MemAvailable:", "balloon_inflate", "balloon_deflate", "oom_kill"} {
		v, err := strconv.ParseInt(fields[k], 10, 64)
		if err != nil || v < 0 {
			return elasticSample{}, invalid
		}
		n[i] = v
	}
	avg, ok := strings.CutPrefix(fields["some"], "avg10=")
	stall, err := strconv.ParseFloat(avg, 64)
	if !ok || err != nil || math.IsNaN(stall) || stall < 0 || stall > 100 || n[1] < n[2] || n[0] > 24*1024*1024 {
		return elasticSample{}, invalid
	}
	return elasticSample{available: n[0] / 1024, returned: (n[1] - n[2]) / 256, oom: n[3], stall: stall}, nil
}

type elasticPolicy struct {
	limit, target      int64 // GiB
	oom                int64
	last, idle, shrink time.Time
}

func (p *elasticPolicy) next(now time.Time, s elasticSample) int64 {
	if now.Sub(p.last) > 15*time.Second {
		p.idle = time.Time{}
	}
	p.last = now
	switch {
	case s.available < 1536 || s.stall >= 5 || s.oom > p.oom:
		p.target = p.limit
	case s.available < 3072 || s.stall >= 1:
		p.target = min(p.limit, p.target+2)
	case s.available >= 4608 && s.stall < 0.1 && p.target > 6:
		if p.idle.IsZero() {
			p.idle = now
		}
		// Do not pile more requests on top of incomplete guest reclamation.
		if now.Sub(p.idle) >= 5*time.Minute && now.Sub(p.shrink) >= 15*time.Second && s.returned+64 >= (p.limit-p.target)*1024 {
			p.target--
			p.shrink = now
		}
		p.oom = s.oom
		return p.target
	}
	p.oom = s.oom
	p.idle = time.Time{}
	return p.target
}
