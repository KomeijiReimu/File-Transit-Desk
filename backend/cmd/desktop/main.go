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
	"strings"
	"syscall"
	"time"

	"filetrans-backend/internal/fsutil"
	"filetrans-backend/internal/host"
	"filetrans-backend/internal/instance"
	"filetrans-backend/web"
	"golang.org/x/term"
)

var version = "2.0.0-dev"

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	data := flag.String("data", "", "应用数据目录")
	noOpen := flag.Bool("no-open", false, "在终端显示一次性本机控制链接，不自动打开窗口")
	initOnly := flag.Bool("init", false, "交互设置长期服务，保存后退出")
	serve := flag.Bool("serve", false, "按已保存的长期服务配置启动，不运行桌面控制中心")
	showVersion := flag.Bool("version", false, "显示版本号")
	send := flag.String("send", "", "在快速分享中确认添加单个文件")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return nil
	}
	if flag.NArg() != 0 || *initOnly && *serve || *send != "" && (*initOnly || *serve || *noOpen || !filepath.IsAbs(*send)) {
		return errors.New("参数无效，请使用 -help 查看可用选项。")
	}
	if !fsutil.ValidResourcePathText(*send) {
		return errors.New("无法使用这个路径，请重命名后再分享。")
	}
	if !web.Available() {
		return errors.New("未内嵌网页资源，请使用发行包或按构建说明启用 embedweb。")
	}
	if *data == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			return err
		}
		*data = filepath.Join(base, "FileTransitDesk")
	}
	root, err := filepath.Abs(*data)
	if err != nil {
		return err
	}
	private := filepath.Join(root, "private")
	if err := os.MkdirAll(private, 0700); err != nil {
		return err
	}
	f, err := instance.Acquire(filepath.Join(private, "server.db"))
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			return err
		}
		if !*noOpen && !*serve && !*initOnly {
			// No credential ever leaves the original process. The owner opens
			// a fresh window on its own desktop, not on the caller's desktop.
			return signalReopen(private, *send)
		}
		return fmt.Errorf("无法独占数据目录，请关闭其他实例：%w", err)
	}
	defer f.Close()
	engine, err := host.New(root)
	if err != nil {
		return err
	}
	defer engine.Close()
	if *initOnly {
		return initialize(engine)
	}
	ctx, quit := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer quit()
	if *serve {
		if s := engine.State(); !s.AdminConfigured && s.Error == "" {
			return errors.New("请先用 -init 或控制中心设置长期服务。")
		}
		if err := engine.StartService(); err != nil {
			return err
		}
		log.Printf("服务已启动：%s", strings.Join(engine.State().Addresses, "  "))
		<-ctx.Done()
		return nil
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer ln.Close()
	desk := &control{engine: engine, address: ln.Addr().String(), quit: quit, picking: make(chan struct{}, 1), dataDir: filepath.Dir(engine.State().Inbox), pendingFile: *send}
	httpd := &http.Server{Handler: desk, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384}
	done := make(chan error, 1)
	go func() { done <- httpd.Serve(ln) }()
	open := func() {
		url, err := desk.launchURL()
		if err != nil {
			log.Print("无法生成控制链接。")
			return
		}
		if *noOpen {
			fmt.Println(url)
			return
		}
		if err := openUI(url); err != nil {
			log.Print("无法打开窗口，请使用 -no-open 在本机浏览器中打开控制中心。")
		}
	}
	wait := func() error { return waitControl(ctx, engine, httpd, done) }
	if !*noOpen {
		_ = os.Remove(filepath.Join(private, "reopen"))
		cleanup := startTray(open, quit)
		defer cleanup()
		// A tray or system quit can spend a long time waiting for transfers.
		// Keep the local reopen path alive until the control listener closes.
		watchCtx, stopWatch := context.WithCancel(context.Background())
		defer stopWatch()
		go watchReopen(watchCtx, private, desk, open)
		return runControlApp(open, quit, wait)
	}
	go open()
	return wait()
}

func waitControl(ctx context.Context, engine *host.Controller, httpd *http.Server, done <-chan error) error {
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		// Close stops admission immediately, but leaves Transfers and Cancel
		// available until the last request finishes. Only UI shutdown is timed.
		drainErr := engine.Close()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return errors.Join(drainErr, httpd.Shutdown(shutdown))
	}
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

func watchReopen(ctx context.Context, dir string, desk *control, open func()) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	path := filepath.Join(dir, "reopen")
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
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
	settings.Username, err = prompt("管理员账号", settings.Username)
	if err != nil {
		return err
	}
	fmt.Print("新管理员密码（至少 12 个字符）：")
	secret, err := term.ReadPassword(int(os.Stdin.Fd()))
	fmt.Println()
	if err != nil {
		return err
	}
	settings.Password = string(secret)
	clear(secret)
	for _, resource := range settings.Resources {
		fmt.Printf("共享位置：%s  上传：%t  下载：%t\n", resource.Path, resource.AllowUpload, resource.AllowDownload)
	}
	answer, err := prompt("保存长期服务设置？输入 yes 确认", "no")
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
