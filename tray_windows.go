//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"

	"siraazhi-pos/db"
)

var (
	trayModShell32          = syscall.NewLazyDLL("shell32.dll")
	trayModUser32           = syscall.NewLazyDLL("user32.dll")
	trayModKernel32         = syscall.NewLazyDLL("kernel32.dll")
	procShellNotifyIconW    = trayModShell32.NewProc("Shell_NotifyIconW")
	procGetModuleHandleW    = trayModKernel32.NewProc("GetModuleHandleW")
	procRegisterClassExW    = trayModUser32.NewProc("RegisterClassExW")
	procCreateWindowExW     = trayModUser32.NewProc("CreateWindowExW")
	procDefWindowProcW      = trayModUser32.NewProc("DefWindowProcW")
	procGetMessageW         = trayModUser32.NewProc("GetMessageW")
	procTranslateMessage    = trayModUser32.NewProc("TranslateMessage")
	procDispatchMessageW    = trayModUser32.NewProc("DispatchMessageW")
	procPostQuitMessage     = trayModUser32.NewProc("PostQuitMessage")
	procLoadImageW          = trayModUser32.NewProc("LoadImageW")
	procLoadIconW           = trayModUser32.NewProc("LoadIconW")
	procCreatePopupMenu     = trayModUser32.NewProc("CreatePopupMenu")
	procAppendMenuW         = trayModUser32.NewProc("AppendMenuW")
	procTrackPopupMenu      = trayModUser32.NewProc("TrackPopupMenu")
	procDestroyMenu         = trayModUser32.NewProc("DestroyMenu")
	procGetCursorPos        = trayModUser32.NewProc("GetCursorPos")
	procSetForegroundWindow = trayModUser32.NewProc("SetForegroundWindow")
	procRegisterWindowMsgW  = trayModUser32.NewProc("RegisterWindowMessageW")
)

const (
	wmDestroy       = 0x0002
	wmApp           = 0x8000
	wmTrayCallback  = wmApp + 1
	wmLButtonUp     = 0x0202
	wmLButtonDblClk = 0x0203
	wmRButtonUp     = 0x0205

	nimAdd    = 0x00000000
	nimDelete = 0x00000002

	nifMessage = 0x00000001
	nifIcon    = 0x00000002
	nifTip     = 0x00000004

	imageIcon       = 1
	lrLoadFromFile  = 0x00000010
	lrDefaultSize   = 0x00000040
	idiApplication  = 32512
	mfString        = 0x00000000
	mfSeparator     = 0x00000800
	tpmRightAlign   = 0x0008
	tpmBottomAlign  = 0x0020
	tpmReturnCmd    = 0x0100

	idmOpenApp     = 1001
	idmOpenBrowser = 1002
	idmExitServer  = 1003
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type notifyIconDataW struct {
	cbSize           uint32
	hWnd             uintptr
	uID              uint32
	uFlags           uint32
	uCallbackMessage uint32
	hIcon            uintptr
	szTip            [128]uint16
	dwState          uint32
	dwStateMask      uint32
	szInfo           [256]uint16
	uVersion         uint32
	szInfoTitle      [64]uint16
	dwInfoFlags      uint32
	guidItem         [16]byte
	hBalloonIcon     uintptr
}

type point struct {
	x int32
	y int32
}

type winMsg struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      point
}

// startSystemTray runs a Windows notification-area (system tray) icon in the background.
// Left-click / double-click reopens the POS window; right-click offers Open, Browser, and Exit.
func startSystemTray(execDir, localURL string, port int) {
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()

		hInst, _, _ := procGetModuleHandleW.Call(0)
		className, _ := syscall.UTF16PtrFromString("SiraazhiPOSTrayClass")
		windowTitle, _ := syscall.UTF16PtrFromString("Siraazhi Pro POS")

		// Load app.ico from executable directory, falling back to default application icon
		var hIcon uintptr
		icoPath := filepath.Join(execDir, "app.ico")
		if _, err := os.Stat(icoPath); err == nil {
			if pIco, err := syscall.UTF16PtrFromString(icoPath); err == nil {
				hIcon, _, _ = procLoadImageW.Call(0, uintptr(unsafe.Pointer(pIco)), imageIcon, 0, 0, lrLoadFromFile|lrDefaultSize)
			}
		}
		if hIcon == 0 {
			hIcon, _, _ = procLoadIconW.Call(0, uintptr(idiApplication))
		}

		var hwndGlobal uintptr
		var nid notifyIconDataW
		taskbarMsgPtr, _ := syscall.UTF16PtrFromString("TaskbarCreated")
		wmTaskbarCreated, _, _ := procRegisterWindowMsgW.Call(uintptr(unsafe.Pointer(taskbarMsgPtr)))

		addTrayIcon := func(hwnd uintptr) {
			nid = notifyIconDataW{
				cbSize:           uint32(unsafe.Sizeof(notifyIconDataW{})),
				hWnd:             hwnd,
				uID:              1,
				uFlags:           nifMessage | nifIcon | nifTip,
				uCallbackMessage: wmTrayCallback,
				hIcon:            hIcon,
			}
			tipText := fmt.Sprintf("Siraazhi Pro POS — Running on port %d", port)
			if tipUTF16, err := syscall.UTF16FromString(tipText); err == nil {
				copy(nid.szTip[:], tipUTF16)
			}
			procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&nid)))
		}

		wndProc := syscall.NewCallback(func(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
			if wmTaskbarCreated != 0 && msg == uint32(wmTaskbarCreated) {
				addTrayIcon(hwnd)
				return 0
			}
			switch msg {
			case wmTrayCallback:
				event := uint32(lParam & 0xFFFF)
				switch event {
				case wmLButtonUp, wmLButtonDblClk:
					go openNativeAppWindow(localURL)
				case wmRButtonUp:
					var pt point
					procGetCursorPos.Call(uintptr(unsafe.Pointer(&pt)))
					procSetForegroundWindow.Call(hwnd)
					hMenu, _, _ := procCreatePopupMenu.Call()
					if hMenu != 0 {
						pOpen, _ := syscall.UTF16PtrFromString("Open POS Billing")
						pBrowser, _ := syscall.UTF16PtrFromString("Open in Browser")
						pExit, _ := syscall.UTF16PtrFromString("Exit POS Server")
						procAppendMenuW.Call(hMenu, mfString, idmOpenApp, uintptr(unsafe.Pointer(pOpen)))
						procAppendMenuW.Call(hMenu, mfString, idmOpenBrowser, uintptr(unsafe.Pointer(pBrowser)))
						procAppendMenuW.Call(hMenu, mfSeparator, 0, 0)
						procAppendMenuW.Call(hMenu, mfString, idmExitServer, uintptr(unsafe.Pointer(pExit)))

						cmd, _, _ := procTrackPopupMenu.Call(
							hMenu,
							tpmRightAlign|tpmBottomAlign|tpmReturnCmd,
							uintptr(pt.x),
							uintptr(pt.y),
							0,
							hwnd,
							0,
						)
						procDestroyMenu.Call(hMenu)

						switch cmd {
						case idmOpenApp:
							go openNativeAppWindow(localURL)
						case idmOpenBrowser:
							go func() {
								c := exec.Command("rundll32", "url.dll,FileProtocolHandler", localURL)
								c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
								_ = c.Start()
							}()
						case idmExitServer:
							procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
							_ = db.CloseDB()
							os.Exit(0)
						}
					}
				}
				return 0

			case wmDestroy:
				procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&nid)))
				procPostQuitMessage.Call(0)
				return 0
			}
			r, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
			return r
		})

		wc := wndClassExW{
			cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
			lpfnWndProc:   wndProc,
			hInstance:     hInst,
			hIcon:         hIcon,
			lpszClassName: className,
		}
		procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

		hwnd, _, _ := procCreateWindowExW.Call(
			0,
			uintptr(unsafe.Pointer(className)),
			uintptr(unsafe.Pointer(windowTitle)),
			0, 0, 0, 0, 0,
			0, 0, hInst, 0,
		)
		if hwnd == 0 {
			return
		}
		hwndGlobal = hwnd
		_ = hwndGlobal
		addTrayIcon(hwnd)

		var m winMsg
		for {
			ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
			if int32(ret) <= 0 {
				break
			}
			procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
			procDispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
		}
	}()
}
