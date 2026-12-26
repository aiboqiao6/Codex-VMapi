package vz

import (
	"testing"
	"time"
)

func TestElasticPolicy(t *testing.T) {
	p := elasticPolicy{limit: 24, target: 24}
	at := time.Unix(100, 0)
	s := elasticSample{available: 12500}
	for i := 0; i < 60; i++ {
		if p.next(at.Add(time.Duration(i)*5*time.Second), s) != 24 {
			t.Fatal("early shrink")
		}
	}
	at = at.Add(300 * time.Second)
	if p.next(at, s) != 23 {
		t.Fatal("idle shrink")
	}
	if p.next(at.Add(5*time.Second), s) != 23 {
		t.Fatal("pending balloon request")
	}
	s.returned = 1024
	if p.next(at.Add(15*time.Second), s) != 22 {
		t.Fatal("second step")
	}
	s.available = 2000
	if p.next(at.Add(20*time.Second), s) != 24 {
		t.Fatal("pressure must grow")
	}
	p.target = 8
	s.available = 1000
	if p.next(at.Add(25*time.Second), s) != 24 {
		t.Fatal("emergency")
	}
	p.target = 8
	s.available = 2600
	if p.next(at.Add(30*time.Second), s) != 10 {
		t.Fatal("normal growth")
	}
	s.available = 7000
	s.stall = 2
	if p.next(at.Add(35*time.Second), s) != 12 {
		t.Fatal("memory stall")
	}
	s.stall = 0
	s.oom = 1
	if p.next(at.Add(40*time.Second), s) != 24 {
		t.Fatal("OOM")
	}
}
func TestElasticBoundsAndGaps(t *testing.T) {
	p := elasticPolicy{limit: 24, target: 6}
	s := elasticSample{available: 6000, returned: 18 * 1024}
	at := time.Unix(100, 0)
	for i := 0; i < 100; i++ {
		if p.next(at, s) != 6 {
			t.Fatal("below floor")
		}
		at = at.Add(5 * time.Second)
	}
	p.target = 10
	s.returned = 14 * 1024
	if p.next(at.Add(time.Hour), s) != 10 {
		t.Fatal("suspended time counted as idle")
	}
	p.target = 22
	s.available = 3500
	if p.next(at.Add(time.Hour+time.Second), s) != 22 {
		t.Fatal("oscillation")
	}
}
func TestElasticTelemetry(t *testing.T) {
	s, err := parseElastic("MemAvailable: 4194304 kB\nballoon_inflate 524288\nballoon_deflate 262144\noom_kill 0\nsome avg10=0.14 avg60=0.25\n")
	if err != nil || s.returned != 1024 || s.available != 4096 || s.stall != 0.14 {
		t.Fatalf("%+v %v", s, err)
	}
	for _, line := range []string{"", "MemAvailable: 9000000 kB", "MemAvailable: 123 kB\nballoon_inflate 0\nballoon_deflate 5\noom_kill 0\nsome avg10=NaN"} {
		if _, err := parseElastic(line); err == nil {
			t.Fatal("accepted invalid data")
		}
	}
}
