//go:build darwin && cgo && macos_smoke

#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <dispatch/dispatch.h>

// Only the test build replaces the final NSWorkspace handoff. Keep the real
// AppKit window, embedded page, event dispatch and WebKit delegates in use.
static NSUInteger handoffs;
static NSUInteger clicks;
static WKWebView *controlView;
static NSWindow *controlWindow;
static NSString *managementURL;
static NSString *const releaseURL = @"https://github.com/KomeijiReimu/File-Transit-Desk/releases/tag/v9.8.7";
static NSString *armedURL;

static void fail(const char *stage) {
    fprintf(stderr, "Mac window check failed: %s\n", stage);
    exit(1);
}

void ftdSmokeOpenURL(NSURL *url) {
    if (!armedURL || ![url.absoluteString isEqualToString:armedURL]) fail("unexpected browser handoff");
    armedURL = nil;
    ++handoffs;
}

static void click(WKWebView *view, NSArray *coords) {
    NSWindow *window = view.window;
    ++clicks;
    NSPoint point = NSMakePoint([coords[0] doubleValue], [coords[1] doubleValue]);
    if (!view.isFlipped) point.y = NSHeight(view.bounds) - point.y;
    point = [view convertPoint:point toView:nil];
    // Queue both events before AppKit dispatches the down event. In particular,
    // don't synchronously enter mouse tracking inside the WebKit callback.
    for (NSUInteger i = 0; i < 2; ++i) {
        NSEvent *event = [NSEvent mouseEventWithType:(i ? NSEventTypeLeftMouseUp : NSEventTypeLeftMouseDown)
            location:point modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
            windowNumber:window.windowNumber context:nil eventNumber:(NSInteger)clicks clickCount:1 pressure:(i ? 0 : 1)];
        [NSApp postEvent:event atStart:NO];
    }
}

typedef enum {
    StartSharing, OpenManagement, VerifyManagement, CheckUpdate,
    OpenRelease, VerifyRelease, CloseUpdate, StopSharing, VerifyStopped
} SmokeStep;

static const char *stages[] = {
    "start", "management", "management-handoff", "update", "release",
    "release-handoff", "close-update", "stop", "stopped"
};

static void probe(SmokeStep step);

static void later(SmokeStep step) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 200 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ probe(step); });
}

// The only synthetic response is the update GET. Start/stop still go to the
// real control server; record their status only, never the request or body.
static void installFixture(WKWebView *view) {
    NSString *script = [NSString stringWithFormat:
        @"(() => {const s=window.__ftdWindowCheck={doc:document,updates:0,mousedown:0,mouseup:0,click:0,start:0,stop:0,miss:0};"
        "for(const type of ['mousedown','mouseup','click']) document.addEventListener(type,e=>{"
            "if(!e.isTrusted) return;if(s.target?.contains(e.target)) s[type]++;else s.miss++;},true);"
        "const original=window.fetch.bind(window);"
        "window.fetch=(input,init)=>{"
            "const url=new URL(input instanceof Request?input.url:input,location.href);"
            "const method=init?.method || input.method || 'GET';"
            "if(method==='GET' && url.href===location.origin+'/control/api/update'){"
                "s.updates++;"
                "return Promise.resolve(new Response(JSON.stringify({version:'v9.8.7',current:false,url:'%@'}),"
                    "{headers:{'Content-Type':'application/json'}}));"
            "}const task=original(input,init);"
            "for(const name of ['start','stop']) if(method==='POST' && url.href===location.origin+'/control/api/'+name){"
                "s[name]=1;task.then(r=>s[name]=r.status,()=>s[name]=-1);"
            "}return task;"
        "};"
        "const mask=document.createElement('style');"
        "mask.textContent='.hd-copy,.hd-bottom-actions small,.hd-dialog .hd-confirm small{visibility:hidden!important}';"
        "document.head.append(mask);})()", releaseURL];
    [view evaluateJavaScript:script completionHandler:^(id result, NSError *error) {
        if (error) fail("installing document checks");
        later(StartSharing);
    }];
}

static void snapshotAndClick(WKWebView *view, NSArray *coords, SmokeStep step) {
    BOOL management = step == OpenManagement;
    if (armedURL || handoffs != (management ? 0 : 1)) fail("handoff before click");
    [view takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *err) {
        if (err || !image || image.size.width < 600 || image.size.height < 360) fail("snapshot");
        NSBitmapImageRep *bitmap = [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        NSString *path = management ? @"management.png" : @"release.png";
        if (![png writeToFile:path atomically:YES]) fail("encoding snapshot");
        armedURL = management ? managementURL : releaseURL;
        click(view, coords);
        later(management ? VerifyManagement : VerifyRelease);
    }];
}

static void probe(SmokeStep step) {
    static int lastStep = -1;
    static NSUInteger attempts, samples;
    if (lastStep != step) {
        lastStep = step;
        attempts = samples = 0;
        printf("Mac window: stage=%s clicks=%lu handoffs=%lu\n", stages[step], (unsigned long)clicks, (unsigned long)handoffs);
    }
    BOOL report = ++attempts % 10 == 0;
    WKWebView *view = nil;
    NSUInteger windows = 0;
    for (NSWindow *window in NSApp.windows) {
        if (![window.contentView isKindOfClass:WKWebView.class]) continue;
        if (++windows > 1) fail("more than one WebView window");
        if (window.visible) view = (WKWebView *)window.contentView;
    }
    if (controlView && (view != controlView || view.window != controlWindow)) fail("original window lost");
    if (!view || view.loading || ![view.URL.path isEqualToString:@"/control"] || (!controlView && view.URL.fragment.length)) {
        if (report) printf("Mac window: wait=%s visible=%d loading=%d\n", stages[step], view != nil, view.loading);
        return later(step);
    }
    if (!controlView) {
        controlView = [view retain];
        controlWindow = [view.window retain];
        if (@available(macOS 14, *)) [NSApp activate];
        else [NSApp activateIgnoringOtherApps:YES];
        [controlWindow makeKeyAndOrderFront:nil];
        return installFixture(view);
    }
    if (step == StartSharing && !controlWindow.isKeyWindow) {
        if (report) printf("Mac window: wait=start reason=focus active=%d\n", NSApp.isActive);
        return later(step);
    }
    NSString *selector, *label;
    switch (step) {
        case StartSharing: case VerifyStopped:
            selector = @".hd-access .hd-main-action"; label = @"开启共享"; break;
        case OpenManagement: case VerifyManagement:
            selector = @".hd-access a[target=_blank]"; label = @"打开管理"; break;
        case CheckUpdate:
            selector = @".hd-bottom-actions button:not(.hd-power)"; label = @"检查更新"; break;
        case OpenRelease: case VerifyRelease:
            selector = @"dialog[open] .hd-actions a[target=_blank]"; label = @"查看发布页"; break;
        case CloseUpdate:
            selector = @"dialog[open] .hd-actions button.hd-button"; label = @"关闭"; break;
        case StopSharing:
            selector = @".hd-access .hd-main-action"; label = @"停止共享"; break;
    }
    BOOL inUpdate = step >= OpenRelease && step <= CloseUpdate;
    NSString *script = [NSString stringWithFormat:
        @"(() => {const s=window.__ftdWindowCheck,q=x=>document.querySelector(x);"
        "if(s?.doc!==document || location.hash || location.search) return [-1];"
        "const a=q('%@'),dialog=q('dialog[open]');"
        "const wait=why=>[why,s.mousedown,s.mouseup,s.click,s.start,s.stop,s.updates,"
            "+!!q('.hd-status.is-active'),+!!q('.hd-error'),+!!dialog,s.miss];"
        "if(s.click!==%lu) return wait('event');"
        "if(!a) return wait('missing');"
        "if(a.disabled || a.getAttribute('aria-disabled')==='true') return wait('disabled');"
        "if(!a.textContent.includes('%@')) return wait('label');"
        "if(%d){if(!dialog || !dialog.querySelector('h2')?.textContent.includes('检查更新') || "
            "!dialog.querySelector('.hd-confirm p')?.textContent.includes('最新发布版本：v9.8.7')) return [-1];"
        "}else if(dialog) return wait('dialog');"
        "for(let n=a;n;n=n.parentElement) if(n.getAnimations().some(x=>x.playState==='running' && "
            "['hd-sheet','hd-appear'].includes(x.animationName))) return wait('animation');"
        "const r=a.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;"
        "if(x<0||x>=innerWidth||y<0||y>=innerHeight){a.scrollIntoView({block:'center'});return wait('scroll');}"
        "if(!a.contains(document.elementFromPoint(x,y))) return wait('covered');"
        "if(s.last!==a || Math.abs(s.x-x)>.5 || Math.abs(s.y-y)>.5){"
            "s.last=a;s.x=x;s.y=y;return wait('layout');}"
        "if(s.updates!==%d || q('.hd-item,.hd-banner,.hd-code,.hd-address-select,.hd-error') || "
            "['http:', 'https:', '/private/', '/Users/', '/var/', '#key='].some(v=>document.body.innerText.includes(v)) || "
            "[...document.querySelectorAll('.hd-copy,.hd-bottom-actions small,.hd-dialog .hd-confirm small')]"
            ".some(e=>getComputedStyle(e).visibility!=='hidden')) return [-1];"
        "if(%d && (q('.hd-access a[target=_blank]') || s.start!==200 || s.stop!==200)) return [-1];"
        "s.target=a;return [x,y,a.href||''];})()", selector, (unsigned long)clicks, label, inUpdate,
        step >= OpenRelease, step == VerifyStopped];
    [view evaluateJavaScript:script completionHandler:^(id result, NSError *error) {
        if (error) fail("evaluating rendered page");
        if (![result isKindOfClass:NSArray.class]) fail("missing document result");
        NSArray *coords = result;
        if (coords.count == 11) {
            if (report) printf("Mac window: wait=%s reason=%s keyWindow=%d down=%d up=%d click=%d start=%d stop=%d update=%d active=%d error=%d dialog=%d offTarget=%d\n",
                stages[step], [coords[0] UTF8String], controlWindow.isKeyWindow, [coords[1] intValue], [coords[2] intValue],
                [coords[3] intValue], [coords[4] intValue], [coords[5] intValue], [coords[6] intValue],
                [coords[7] intValue], [coords[8] intValue], [coords[9] intValue], [coords[10] intValue]);
            return later(step);
        }
        if (coords.count != 3) fail("unexpected document, response or visible data");
        if (step == StartSharing) {
            puts("Mac window: start button visible and hit-tested");
            click(view, coords);
            return later(OpenManagement);
        }
        if (step == OpenManagement || step == VerifyManagement || step == OpenRelease || step == VerifyRelease) {
            BOOL management = step == OpenManagement || step == VerifyManagement;
            if (![coords[2] isEqualToString:(management ? managementURL : releaseURL)]) fail("unexpected link target");
            if (step == OpenManagement || step == OpenRelease) {
                puts(management ? "Mac window: loopback management link visible and hit-tested" :
                    "Mac window: fixed release version and link visible and hit-tested");
                return snapshotAndClick(view, coords, step);
            }
            if (armedURL) {
                if (report) printf("Mac window: wait=%s reason=delegate\n", stages[step]);
                return later(step);
            }
            if (handoffs != (management ? 1 : 2)) fail("handoff count");
            if (++samples < 6) return later(step);
            puts(management ? "Mac window: management handoff once, same window and document" :
                "Mac window: release handoff once, same window and document");
            return later(management ? CheckUpdate : CloseUpdate);
        }
        if (step != VerifyStopped) {
            click(view, coords);
            return later(step == CheckUpdate ? OpenRelease : step == CloseUpdate ? StopSharing : VerifyStopped);
        }
        if (clicks != 6 || armedURL || handoffs != 2) fail("final click or handoff count");
        puts("Mac window: both links delivered once, update closed and sharing stopped in the original window");
        [NSApp terminate:nil];
    }];
}

void ftdStartWindowSmoke(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        managementURL = [[NSProcessInfo.processInfo.environment objectForKey:@"FTD_MAC_SMOKE_ORIGIN"] copy];
        setvbuf(stdout, NULL, _IONBF, 0);
        puts("Mac window: AppKit main queue running");
        later(StartSharing);
    });
}
