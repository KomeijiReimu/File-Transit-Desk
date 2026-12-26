//go:build darwin && cgo

#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <dispatch/dispatch.h>
#import <stdatomic.h>
#import "_cgo_export.h"

// The HTTP listener and reopen watcher run on Go threads. Only this recovery
// bit crosses threads; the entire window lifetime belongs to the main queue.
static atomic_bool needsControl;

@interface FTDAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate> {
    NSWindow *_window;
    NSString *_base;
    WKNavigation *_launch;
    BOOL _allowLoad;
}
@property(nonatomic) uintptr_t handle;
@end

@implementation FTDAppDelegate
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    ftdOpenControl(self.handle);
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)visible {
    ftdOpenControl(self.handle);
    return NO; // Don't let AppKit create an untitled window.
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)app {
    ftdQuitControl(self.handle);
    return NSTerminateCancel; // Let Go shut down the listeners and drain transfers.
}

- (BOOL)windowShouldClose:(NSWindow *)sender {
    [sender orderOut:nil];
    return NO; // Keep the live Vue document, including any unsaved settings.
}

- (void)showControl:(NSString *)base key:(NSString *)key {
    if (!_window) {
        _base = [base copy];
        NSRect rect = NSMakeRect(0, 0, 1080, 760);
        _window = [[NSClassFromString(@"NSWindow") alloc] initWithContentRect:rect
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                      NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
            backing:NSBackingStoreBuffered defer:NO];
        _window.delegate = self;
        _window.title = @"文件传输台";
        _window.contentMinSize = NSMakeSize(760, 540);
        _window.restorable = NO;
        _window.releasedWhenClosed = NO;
        _window.tabbingMode = NSWindowTabbingModeDisallowed;
        NSRect screen = _window.screen.visibleFrame;
        NSRect frame = _window.frame;
        if (screen.size.width > 0 && screen.size.height > 0) {
            frame.size.width = MIN(frame.size.width, screen.size.width);
            frame.size.height = MIN(frame.size.height, screen.size.height);
            [_window setFrame:frame display:NO];
        }
        [_window center];

        WKWebViewConfiguration *config = [NSClassFromString(@"WKWebViewConfiguration") new];
        config.websiteDataStore = [NSClassFromString(@"WKWebsiteDataStore") nonPersistentDataStore];
        config.preferences.javaScriptCanOpenWindowsAutomatically = NO;
        WKWebView *view = [[NSClassFromString(@"WKWebView") alloc] initWithFrame:_window.contentView.bounds configuration:config];
        [config release];
        view.navigationDelegate = self;
        view.UIDelegate = self;
        view.allowsLinkPreview = NO;
        _window.contentView = view;
        [view release];
    }
    if (key.length) {
        // Load only the clean address. The existing Vue takeLaunchKey() removes
        // the fragment from this same ephemeral history entry before exchange.
        WKWebView *view = (WKWebView *)_window.contentView;
        NSString *source = [NSString stringWithFormat:
            @"if(location.href==='%@')history.replaceState(history.state,'','#key=%@')", _base, key];
        WKUserScript *script = [[NSClassFromString(@"WKUserScript") alloc] initWithSource:source
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES];
        WKUserContentController *scripts = view.configuration.userContentController;
        [scripts removeAllUserScripts];
        [scripts addUserScript:script];
        [script release];
        _allowLoad = YES;
        [_launch release];
        _launch = nil;
        _launch = [[view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:_base]]] retain];
        if (!_launch) [self invalidateControl:view];
    }
    if (_window.miniaturized) [_window deminiaturize:nil];
    NSApplication *app = [NSClassFromString(@"NSApplication") sharedApplication];
    if (@available(macOS 14, *)) [app activate];
    else [app activateIgnoringOtherApps:YES];
    [_window makeKeyAndOrderFront:nil];
}

- (void)openExternalURL:(NSURL *)url {
#ifdef FTD_MACOS_SMOKE
    extern void ftdSmokeOpenURL(NSURL *url);
    ftdSmokeOpenURL(url);
#else
    [[NSClassFromString(@"NSWorkspace") sharedWorkspace] openURL:url];
#endif
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    // WebKit blocks automatic popups. Route link activations only here, without
    // requiring a mouse event or forwarding request headers to the browser.
    BOOL link = action.navigationType == WKNavigationTypeLinkActivated;
    BOOL document = [view.URL.absoluteString isEqualToString:_base];
    BOOL source = [action.sourceFrame.request.URL.absoluteString isEqualToString:_base];
    BOOL get = [action.request.HTTPMethod isEqualToString:@"GET"];
#ifdef FTD_MACOS_SMOKE
    if (!_allowLoad && _window) {
        printf("Mac window: navigation new=%d link=%d main=%d document=%d source=%d get=%d\n",
            !action.targetFrame, link, action.sourceFrame.isMainFrame, document, source, get);
    }
#endif
    if (!action.targetFrame && link && action.sourceFrame.isMainFrame && document && source && get) {
        NSURL *target = action.request.URL;
        if (ftdExternalControlLink((char *)target.absoluteString.UTF8String, (char *)_base.UTF8String)) {
            [self openExternalURL:target];
        }
    }
    BOOL allowed = _allowLoad && action.targetFrame.isMainFrame && get &&
        [action.request.URL.absoluteString isEqualToString:_base];
    if (allowed) _allowLoad = NO;
    decide(allowed ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationResponse:(WKNavigationResponse *)response
    decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
    BOOL allowed = response.isForMainFrame && response.canShowMIMEType &&
        [response.response.URL.absoluteString isEqualToString:_base];
    decide(allowed ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
}

- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)config
    forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
    return nil;
}

// File input for the existing Vue import flow. Only a user-selected file is
// exposed to WebKit; this does not provide a native filesystem bridge.
- (void)webView:(WKWebView *)view runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
    initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))complete {
    if (!frame.isMainFrame || ![view.URL.absoluteString isEqualToString:_base]) {
        complete(nil);
        return;
    }
    NSOpenPanel *panel = [NSClassFromString(@"NSOpenPanel") openPanel];
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    panel.canChooseDirectories = NO;
    [panel beginSheetModalForWindow:_window completionHandler:^(NSModalResponse result) {
        complete(result == NSModalResponseOK ? panel.URLs : nil);
    }];
}

- (void)webView:(WKWebView *)view didFinishNavigation:(WKNavigation *)navigation {
    if (navigation != _launch) return;
    [_launch release];
    _launch = nil;
    [view.configuration.userContentController removeAllUserScripts];
}

- (void)invalidateControl:(WKWebView *)view {
    [_launch release];
    _launch = nil;
    _allowLoad = NO;
    [view.configuration.userContentController removeAllUserScripts];
    atomic_store(&needsControl, YES);
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)view {
    [self invalidateControl:view];
}

- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (_launch && navigation == _launch) [self invalidateControl:view];
}

- (void)webView:(WKWebView *)view didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    if (_launch && navigation == _launch) [self invalidateControl:view];
}

- (void)dealloc {
    WKWebView *view = (WKWebView *)_window.contentView;
    view.navigationDelegate = nil;
    view.UIDelegate = nil;
    _window.delegate = nil;
    [_window close];
    [_window release];
    [_launch release];
    [_base release];
    [super dealloc];
}
@end

int ftdNeedsControl(void) {
    return atomic_load(&needsControl);
}

void ftdShowControl(const char *base, const char *key) {
    @autoreleasepool {
        NSString *address = [NSString stringWithUTF8String:base];
        NSString *token = [NSString stringWithUTF8String:key];
        if (token.length) atomic_store(&needsControl, NO);
        dispatch_async(dispatch_get_main_queue(), ^{
            NSApplication *app = [NSClassFromString(@"NSApplication") sharedApplication];
            [(FTDAppDelegate *)app.delegate showControl:address key:token];
        });
    }
}

int ftdLoadAppKit(void) {
    @autoreleasepool {
        // Link only Foundation so CLI and service launches never load AppKit.
        NSBundle *kit = [NSBundle bundleWithPath:@"/System/Library/Frameworks/AppKit.framework"];
        NSBundle *web = [NSBundle bundleWithPath:@"/System/Library/Frameworks/WebKit.framework"];
        return [kit load] && [web load] && NSClassFromString(@"NSApplication") &&
            NSClassFromString(@"NSWindow") && NSClassFromString(@"NSEvent") && NSClassFromString(@"WKWebView") &&
            NSClassFromString(@"WKWebsiteDataStore") && NSClassFromString(@"WKWebViewConfiguration") &&
            NSClassFromString(@"WKUserScript");
    }
}

// There is no main nib. Send edit commands through the normal responder chain
// so WKWebView owns the clipboard, selection and input method handling.
static NSMenu *addMenu(NSMenu *bar, NSString *title) {
    NSMenu *menu = [[[NSClassFromString(@"NSMenu") alloc] initWithTitle:title] autorelease];
    [bar addItemWithTitle:title action:NULL keyEquivalent:@""].submenu = menu;
    return menu;
}

static void installMenu(NSApplication *app) {
    NSMenu *bar = [[NSClassFromString(@"NSMenu") new] autorelease];
    NSMenu *application = addMenu(bar, @"文件传输台");
    [application addItemWithTitle:@"退出文件传输台" action:@selector(terminate:) keyEquivalent:@"q"];
    NSMenu *edit = addMenu(bar, @"编辑");
    [edit addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
    [edit addItemWithTitle:@"重做" action:@selector(redo:) keyEquivalent:@"Z"];
    [edit addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [edit addItemWithTitle:@"复制" action:@selector(copy:) keyEquivalent:@"c"];
    [edit addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [edit addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
    NSMenu *window = addMenu(bar, @"窗口");
    [window addItemWithTitle:@"最小化" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [window addItemWithTitle:@"关闭" action:@selector(performClose:) keyEquivalent:@"w"];
    app.mainMenu = bar;
}

void ftdRunApp(uintptr_t handle) {
    @autoreleasepool {
        NSApplication *app = [NSClassFromString(@"NSApplication") sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        installMenu(app);
        FTDAppDelegate *delegate = [FTDAppDelegate new];
        delegate.handle = handle;
        app.delegate = delegate;
        [app run];
        app.delegate = nil;
        [delegate release];
    }
}

void ftdStopApp(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        NSApplication *app = [NSClassFromString(@"NSApplication") sharedApplication];
        [app stop:nil];
        // stop: takes effect after the next event, even if there are no windows.
        NSEvent *wake = [NSClassFromString(@"NSEvent") otherEventWithType:NSEventTypeApplicationDefined
            location:NSZeroPoint modifierFlags:0 timestamp:0 windowNumber:0 context:nil
            subtype:0 data1:0 data2:0];
        [app postEvent:wake atStart:YES];
    });
}

int ftdExerciseDelegate(uintptr_t handle) {
    @autoreleasepool {
        FTDAppDelegate *delegate = [FTDAppDelegate new];
        delegate.handle = handle;
        [delegate applicationDidFinishLaunching:nil];
        BOOL handled = [delegate applicationShouldHandleReopen:nil hasVisibleWindows:NO];
        NSApplicationTerminateReply reply = [delegate applicationShouldTerminate:nil];
        [delegate release];
        return !handled && reply == NSTerminateCancel;
    }
}

#ifdef FTD_MACOS_SMOKE
// Exercise both delegate routes for supplied WebKit action metadata. This
// stand-in does not simulate input events or WebKit's automatic popup policy.
@interface FTDLinkProbe : FTDAppDelegate
@property(nonatomic, assign) NSURL *URL;
@property(nonatomic, assign) NSURLRequest *request;
@property(nonatomic, assign) WKFrameInfo *sourceFrame;
@property(nonatomic, assign) WKFrameInfo *targetFrame;
@property(nonatomic) BOOL isMainFrame;
@property(nonatomic) WKNavigationType navigationType;
@property(nonatomic) int opens;
@property(nonatomic) BOOL wrongURL;
@end

@implementation FTDLinkProbe
- (void)openExternalURL:(NSURL *)url {
    self.opens++;
    if (![url isEqual:self.request.URL]) self.wrongURL = YES;
}

- (BOOL)checkOpens:(int)expected {
    self.opens = 0;
    __block int decisions = 0;
    __block BOOL canceled = NO;
    WKWebView *view = (WKWebView *)self;
    WKNavigationAction *action = (WKNavigationAction *)self;
    [self webView:view decidePolicyForNavigationAction:action decisionHandler:^(WKNavigationActionPolicy policy) {
        decisions++;
        canceled = policy == WKNavigationActionPolicyCancel;
    }];
    WKWebView *popup = [self webView:view createWebViewWithConfiguration:nil forNavigationAction:action windowFeatures:nil];
    return decisions == 1 && canceled && !popup && !self.wrongURL && self.opens == expected;
}

- (BOOL)exerciseBase:(NSString *)base target:(NSString *)target expected:(int)expected {
    _base = [base copy];
    self.URL = [NSURL URLWithString:base];
    FTDLinkProbe *frame = [[FTDLinkProbe new] autorelease];
    frame.isMainFrame = YES;
    frame.request = [NSURLRequest requestWithURL:self.URL];
    self.sourceFrame = (WKFrameInfo *)frame;
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:target]];
    self.request = request;
    self.navigationType = WKNavigationTypeLinkActivated;
    if (![self checkOpens:expected]) return NO;
    self.targetFrame = self.sourceFrame;
    if (![self checkOpens:0]) return NO;
    self.targetFrame = nil;
    self.navigationType = WKNavigationTypeOther;
    if (![self checkOpens:0]) return NO;
    self.navigationType = WKNavigationTypeLinkActivated;
    request.HTTPMethod = @"POST";
    if (![self checkOpens:0]) return NO;
    request.HTTPMethod = @"GET";
    frame.isMainFrame = NO;
    if (![self checkOpens:0]) return NO;
    frame.isMainFrame = YES;
    frame.request = [NSURLRequest requestWithURL:[NSURL URLWithString:@"about:blank"]];
    if (![self checkOpens:0]) return NO;
    frame.request = [NSURLRequest requestWithURL:self.URL];
    self.URL = [NSURL URLWithString:@"about:blank"];
    return [self checkOpens:0];
}
@end

int ftdExerciseControlLink(const char *base, const char *target, int expected) {
    @autoreleasepool {
        FTDLinkProbe *probe = [[FTDLinkProbe new] autorelease];
        return [probe exerciseBase:[NSString stringWithUTF8String:base]
            target:[NSString stringWithUTF8String:target] expected:expected];
    }
}
#endif
