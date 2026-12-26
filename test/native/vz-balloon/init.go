package main

import (
	"fmt"
	"os"
	"runtime"
	"runtime/debug"
	"strings"
	"syscall"
	"time"
)

func main() {
	if os.Getpid() != 1 {
		panic("only run as init in the disposable VM")
	}
	if err := os.Mkdir("/dev", 0755); err != nil && !os.IsExist(err) {
		panic(err)
	}
	if err := syscall.Mount("devtmpfs", "/dev", "devtmpfs", 0, ""); err != nil {
		panic(err)
	}
	if err := os.Mkdir("/proc", 0755); err != nil && !os.IsExist(err) {
		panic(err)
	}
	if err := syscall.Mount("proc", "/proc", "proc", 0, ""); err != nil {
		panic(err)
	}
	f, err := os.OpenFile("/dev/hvc0", os.O_WRONLY, 0)
	if err != nil {
		panic(err)
	}
	var load []byte
	for n := 0; ; n++ {
		if n == 6 {
			load = make([]byte, 384<<20)
			for i := 0; i < len(load); i += 4096 {
				load[i] = 1
			}
		}
		if n == 12 {
			load = nil
			debug.FreeOSMemory()
		}
		fmt.Fprintf(f, "tick=%d load=%d ", n, len(load)>>20)
		for _, name := range []string{"meminfo", "vmstat"} {
			buf, err := os.ReadFile("/proc/" + name)
			if err != nil {
				panic(err)
			}
			for _, line := range strings.Split(string(buf), "\n") {
				if strings.HasPrefix(line, "MemAvailable:") || strings.HasPrefix(line, "balloon_inflate ") || strings.HasPrefix(line, "balloon_deflate ") {
					fmt.Fprintf(f, "%s ", line)
				}
			}
		}
		fmt.Fprintln(f)
		runtime.KeepAlive(load)
		time.Sleep(time.Second)
	}
}
