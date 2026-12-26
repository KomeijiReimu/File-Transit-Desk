// Command desktop runs the local control center. File sharing is opt-in;
// launching the GUI (including on OS login) never opens a LAN listener.
package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/host"
	"filetrans-backend/web"
	"golang.org/x/term"
)

var version = "2.0.0-dev"

// Windows GUI builds attach to a parent console only for CLI modes. Attaching
// replaces its control handler, so it needs a separate shutdown notification.
var reportStartupFailure = func() {}
var watchConsoleQuit = func(quit func()) func() { return func() {} }

func main() {
	if err := run(); err != nil {
		reportStartupFailure()
		log.Fatal(err)
	}
}

func run() error {
	data := flag.String("data", "", "应用数据目录")
	noOpen := flag.Bool("no-open", false, "在终端显示一次性本机控制链接，不自动打开窗口")
	initOnly := flag.Bool("init", false, "设置管理员并允许浏览器管理，保存后退出")
	serve := flag.Bool("serve", false, "使用已保存的账号设置启动，不打开控制中心")
	showVersion := flag.Bool("version", false, "显示版本号")
	send := flag.String("send", "", "在控制中心确认共享文件")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return nil
	}
	if flag.NArg() != 0 || *initOnly && *serve || *send != "" && (*initOnly || *serve || *noOpen || !filepath.IsAbs(*send)) {
		return errors.New("参数无效，请使用 -help 查看可用选项。")
	}
	pending, err := resolveSendPath(*send)
	if err != nil {
		return err
	}
	if !web.Available() {
		return errors.New("未内嵌网页资源，请使用发行包或按构建说明启用 embedweb。")
	}
	interactive := !*noOpen && !*serve && !*initOnly
	plan, err := discoverStorage(*data, interactive)
	if err != nil {
		return err
	}
	desk := &control{plan: plan, fixedRoot: *data != "", picking: make(chan struct{}, 1), pendingFile: pending}
	if plan.Root != "" {
		if err := desk.attach(plan.Root); err != nil {
			if interactive && errors.Is(err, errBusyProfile) {
				return signalReopen(filepath.Join(plan.Root, "private"), pending)
			}
			return err
		}
	} else if !interactive {
		return errors.New("请用 -data 指定数据目录。")
	}
	defer desk.detach()
	if *initOnly {
		return initialize(desk.engine)
	}
	ctx, quit := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer quit()
	defer watchConsoleQuit(quit)()
	if *serve {
		// StartService checks the account profile, including its remote
		// management policy. A local-only profile has no user-set admin password.
		if err := desk.engine.StartService(); err != nil {
			return err
		}
		log.Printf("服务已启动：%s", strings.Join(desk.engine.State().Addresses, "  "))
		<-ctx.Done()
		return nil
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer ln.Close()
	desk.address, desk.quit = ln.Addr().String(), quit
	var show func(func() (string, error), bool) error
	if interactive {
		cacheRoot := desk.dataDir
		if cacheRoot == "" && runtime.GOOS == "windows" {
			// The initial picker must run before any permanent data is created.
			cacheRoot, err = os.MkdirTemp("", "ftd-setup-")
			if err != nil {
				return err
			}
			defer os.RemoveAll(cacheRoot)
		}
		var release func()
		show, release = newControlWindow(cacheRoot)
		defer release()
	}
	httpd := &http.Server{Handler: desk, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384}
	done := make(chan error, 1)
	go func() { done <- httpd.Serve(ln) }()
	open := func() {
		if *noOpen {
			url, err := desk.launchURL()
			if err != nil {
				log.Print("无法生成控制链接。")
				quit()
				return
			}
			fmt.Println(url)
			return
		}
		desk.windowMu.Lock()
		defer desk.windowMu.Unlock()
		if err := show(desk.launchURL, desk.windowExpired()); err != nil {
			log.Print("无法打开窗口，请使用 -no-open 在本机浏览器中打开控制中心。")
		}
	}
	wait := func() error { return waitControl(ctx, desk, httpd, done) }
	if !*noOpen {
		cleanup := startTray(open, quit)
		defer cleanup()
		// A tray or system quit can spend a long time waiting for transfers.
		// Keep the local reopen path alive until the control listener closes.
		watchCtx, stopWatch := context.WithCancel(context.Background())
		defer stopWatch()
		go watchReopen(watchCtx, desk, open)
		return runControlApp(open, quit, wait)
	}
	go open()
	return wait()
}

func waitControl(ctx context.Context, desk *control, httpd *http.Server, done <-chan error) error {
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		// Close stops admission immediately, but leaves Transfers and Cancel
		// available until the last request finishes. Only UI shutdown is timed.
		drainErr := desk.closeEngine()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return errors.Join(drainErr, httpd.Shutdown(shutdown))
	}
}

// Resolve only the explicit -send selection, using the same spelling as a
// saved resource. Unavailable paths still get the usual error on confirmation.
func resolveSendPath(path string) (string, error) {
	if path != "" && fsutil.ValidResourcePathText(path) {
		if real, err := filepath.EvalSymlinks(path); err == nil {
			path = real
		}
	}
	if !fsutil.ValidResourcePathText(path) {
		return "", errors.New("无法使用这个路径，请重命名后再分享。")
	}
	return path, nil
}

func signalReopen(dir, file string) error {
	// The first instance only offers the path for confirmation. Never expose
	// a new file or start a listener in response to an IPC message.
	f, err := os.CreateTemp(dir, ".reopen-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.WriteString(file)
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(dir, "reopen"))
}

func watchReopen(ctx context.Context, desk *control, open func()) {
	tick := time.NewTicker(300 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			desk.dataMu.RLock()
			root := desk.dataDir
			desk.dataMu.RUnlock()
			if root == "" {
				continue
			}
			path := filepath.Join(root, "private", "reopen")
			if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() || info.Size() > 128*1024 {
				continue
			}
			data, err := os.ReadFile(path)
			if err != nil || os.Remove(path) != nil {
				continue
			}
			if file := string(data); filepath.IsAbs(file) && fsutil.ValidResourcePathText(file) {
				desk.mu.Lock()
				desk.pendingFile = file
				desk.mu.Unlock()
			}
			open()
		}
	}
}

func initialize(engine *host.Controller) error {
	if !term.IsTerminal(int(os.Stdin.Fd())) {
		return errors.New("请在交互式终端中设置管理员密码。")
	}
	settings, err := engine.Profile("server")
	if err != nil {
		return err
	}
	input := bufio.NewReader(os.Stdin)
	prompt := func(label, current string) (string, error) {
		fmt.Printf("%s [%s]：", label, current)
		line, err := input.ReadString('\n')
		if err != nil {
			return "", err
		}
		if value := strings.TrimSpace(line); value != "" {
			return value, nil
		}
		return current, nil
	}
	settings.Host, err = prompt("监听 IP", settings.Host)
	if err != nil {
		return err
	}
	// An explicit CLI address must never be replaced by LAN autodetection.
	settings.AutoHost = false
	settings.Username, err = prompt("管理员账号", settings.Username)
	if err != nil {
		return err
	}
	fmt.Print("新管理员密码：")
	secret, err := term.ReadPassword(int(os.Stdin.Fd()))
	fmt.Println()
	if err != nil {
		return err
	}
	settings.Password = string(secret)
	clear(secret)
	settings.RemoteAdmin = true
	fmt.Println("保存后，可以通过浏览器登录管理员账号。")
	for _, resource := range settings.Resources {
		fmt.Printf("共享位置：%s  上传：%t  下载：%t\n", resource.Path, resource.AllowUpload, resource.AllowDownload)
	}
	answer, err := prompt("保存设置？输入 yes 确认", "no")
	if err != nil {
		return err
	}
	if answer != "yes" {
		return errors.New("已取消，未保存设置。")
	}
	if err := engine.Save(settings); err != nil {
		return err
	}
	fmt.Printf("已保存。使用 -serve 启动，端口 %d。\n", settings.Port)
	return nil
}
