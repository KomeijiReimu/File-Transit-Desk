//go:build darwin && cgo

#import <AppKit/AppKit.h>
#import <dispatch/dispatch.h>
#import "_cgo_export.h"

@interface FTDAppDelegate : NSObject <NSApplicationDelegate>
@property(nonatomic) uintptr_t handle;
@end

@implementation FTDAppDelegate
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    ftdOpenControl(self.handle);
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)visible {
    ftdOpenControl(self.handle);
    return NO; // The browser, not AppKit, owns the control window.
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)app {
    ftdQuitControl(self.handle);
    return NSTerminateCancel; // Let Go shut down the listeners and drain transfers.
}
@end

int ftdLoadAppKit(void) {
    @autoreleasepool {
        // Link only Foundation so CLI and service launches never load AppKit.
        NSBundle *kit = [NSBundle bundleWithPath:@"/System/Library/Frameworks/AppKit.framework"];
        return [kit load] && NSClassFromString(@"NSApplication") && NSClassFromString(@"NSEvent");
    }
}

void ftdRunApp(uintptr_t handle) {
    @autoreleasepool {
        NSApplication *app = [NSClassFromString(@"NSApplication") sharedApplication];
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
