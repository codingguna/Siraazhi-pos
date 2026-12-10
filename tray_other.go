//go:build !windows

package main

func startSystemTray(execDir, localURL string, port int) {
	// No-op on non-Windows platforms
}
