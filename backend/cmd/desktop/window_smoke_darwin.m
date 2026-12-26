//go:build darwin && cgo && macos_smoke

#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <dispatch/dispatch.h>

// Only the test build replaces the final NSWorkspace handoff. Keep the real
// AppKit window, embedded page, event dispatch and WebKit delegates in use.
static NSUInteger handoffs;
static WKWebView *controlView;
static NSString *expected;

static void fail(const char *stage) {
    fprintf(stderr, "Mac window check failed: %s\n", stage);
    exit(1);
}

void ftdSmokeOpenURL(NSURL *url) {
    if (![url.absoluteString isEqualToString:expected] || ++handoffs != 1) fail("unexpected browser handoff");
}

static void click(WKWebView *view, NSArray *coords) {
    NSWindow *window = view.window;
    NSPoint point = NSMakePoint([coords[0] doubleValue], [coords[1] doubleValue]);
    if (!view.isFlipped) point.y = NSHeight(view.bounds) - point.y;
    point = [view convertPoint:point toView:nil];
    for (NSUInteger i = 0; i < 2; ++i) {
        NSEvent *event = [NSEvent mouseEventWithType:(i ? NSEventTypeLeftMouseUp : NSEventTypeLeftMouseDown)
            location:point modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
            windowNumber:window.windowNumber context:nil eventNumber:0 clickCount:1 pressure:(i ? 0 : 1)];
        [window sendEvent:event];
    }
}

static void probe(int step);

static void later(int step) {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 200 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{ probe(step); });
}

static void probe(int step) {
    WKWebView *view = nil;
    NSUInteger windows = 0;
    for (NSWindow *window in NSApp.windows) {
        if (![window.contentView isKindOfClass:WKWebView.class]) continue;
        if (++windows > 1) fail("more than one WebView window");
        if (window.visible) view = (WKWebView *)window.contentView;
    }
    if (controlView && view != controlView) fail("original window lost");
    if (!view || view.loading || ![view.URL.path isEqualToString:@"/control"]) return later(step);
    NSString *selector = step ? @".hd-access a[target=_blank]" : @".hd-access .hd-main-action";
    NSString *script = [NSString stringWithFormat:
        @"(() => {const a=document.querySelector('%@'); if(!a || a.getAttribute('aria-disabled')==='true') return null;"
        "if(!a.textContent.includes('%@')) return null; const r=a.getBoundingClientRect();"
        "const x=r.x+r.width/2,y=r.y+r.height/2; if(!a.contains(document.elementFromPoint(x,y))) return null;"
        "if(location.hash || location.search || document.querySelector('.hd-item.is-selected') || "
        "document.body.innerText.includes('/private/') || document.body.innerText.includes('/Users/')) return [-1];"
        "if(%d===0) window.__ftdWindowCheck=true; if(!window.__ftdWindowCheck) return [-1];"
        "return [x,y,a.href||''];})()", selector, step ? @"打开管理" : @"开启共享", step];
    [view evaluateJavaScript:script completionHandler:^(id result, NSError *error) {
        if (error) fail("evaluating rendered page");
        if (![result isKindOfClass:NSArray.class]) return later(step);
        NSArray *coords = result;
        if (coords.count != 3) fail("unexpected document or visible path");
        if (step == 0) {
            controlView = [view retain];
            puts("Mac window: start button visible and hit-tested");
            click(view, coords);
            return later(1);
        }
        if (![coords[2] isEqualToString:expected]) fail("management target");
        if (step == 1) {
            if (handoffs) fail("handoff before click");
            puts("Mac window: loopback management link visible and hit-tested");
            [view takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *err) {
                if (err || !image || image.size.width < 600 || image.size.height < 360) fail("snapshot");
                NSBitmapImageRep *bitmap = [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
                NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                if (![png writeToFile:@"management.png" atomically:YES]) fail("encoding snapshot");
                click(view, coords);
                later(2);
            }];
            return;
        }
        if (!handoffs) return later(2);
        if (step == 2) puts("Mac window: management click delivered to browser boundary");
        if (step < 7) return later(step + 1);
        if (handoffs != 1) fail("handoff count");
        puts("Mac window: one handoff, same document and one WebView window across five further samples");
        [NSApp terminate:nil];
    }];
}

void ftdStartWindowSmoke(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        expected = [[NSProcessInfo.processInfo.environment objectForKey:@"FTD_MAC_SMOKE_ORIGIN"] copy];
        setvbuf(stdout, NULL, _IONBF, 0);
        puts("Mac window: AppKit main queue running");
        later(0);
    });
}
