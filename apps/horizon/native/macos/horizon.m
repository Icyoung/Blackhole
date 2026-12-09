#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#include <stdlib.h>
#include <string.h>
#import <ServiceManagement/ServiceManagement.h>

void horizon_prevent_idle_sleep(void) {
    static id<NSObject> activity;
    if (!activity) {
        activity = [NSProcessInfo.processInfo
            beginActivityWithOptions:NSActivityIdleSystemSleepDisabled | NSActivityUserInitiated
                              reason:@"Horizon daemon serving remote terminals"];
    }
}

@interface HorizonInactiveWindowButtonFill : NSView
@end

@implementation HorizonInactiveWindowButtonFill
- (NSView *)hitTest:(NSPoint)point {
    return nil;
}

- (void)drawRect:(NSRect)dirtyRect {
    NSRect bounds = self.bounds;
    CGFloat diameter = MIN(14.0, MIN(NSWidth(bounds), NSHeight(bounds)));
    NSRect circle = NSMakeRect(NSMidX(bounds) - diameter / 2,
                               NSMidY(bounds) - diameter / 2, diameter, diameter);
    const CGFloat edge = 205.0 / 255.0;
    const CGFloat fill = 216.0 / 255.0;
    [[NSColor colorWithSRGBRed:edge green:edge blue:edge alpha:1.0] setFill];
    [[NSBezierPath bezierPathWithOvalInRect:circle] fill];
    [[NSColor colorWithSRGBRed:fill green:fill blue:fill alpha:1.0] setFill];
    [[NSBezierPath bezierPathWithOvalInRect:NSInsetRect(circle, 0.5, 0.5)] fill];
}
@end

@interface HorizonZoomButtonSnapshot : NSImageView
@end

@implementation HorizonZoomButtonSnapshot
- (NSView *)hitTest:(NSPoint)point {
    return nil;
}
@end

static void updateInactiveWindowButtonFill(NSButton *button, BOOL inactive) {
    for (NSView *view in button.subviews) {
        if ([view isKindOfClass:HorizonInactiveWindowButtonFill.class]) {
            view.hidden = !inactive;
            return;
        }
    }
    if (inactive) {
        HorizonInactiveWindowButtonFill *fill =
            [[HorizonInactiveWindowButtonFill alloc] initWithFrame:button.bounds];
        fill.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [button addSubview:fill positioned:NSWindowAbove relativeTo:nil];
    }
}

@interface HorizonWindowButtonLayout : NSObject {
    __weak NSButton *_closeButton;
    CGFloat _leftOffsets[3];
    BOOL _aligning;
}
@property (weak) NSWindow *window;
@property (strong) NSHashTable<NSView *> *observedViews;
@property (strong) HorizonZoomButtonSnapshot *zoomSnapshot;
@property (weak) NSButton *snapshotButton;
@property CGFloat zoomButtonAlpha;
- (void)align;
- (void)startLiveResize:(NSNotification *)notification;
- (void)endLiveResize:(NSNotification *)notification;
@end

@implementation HorizonWindowButtonLayout
- (void)observeFrame:(NSView *)view {
    if (!view || [self.observedViews containsObject:view]) return;
    [self.observedViews addObject:view];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(frameChanged:)
                                               name:NSViewFrameDidChangeNotification object:view];
    view.postsFrameChangedNotifications = YES;
}

- (void)frameChanged:(NSNotification *)notification {
    [self align];
}

- (void)startLiveResize:(NSNotification *)notification {
    if (self.zoomSnapshot || (self.window.styleMask & NSWindowStyleMaskFullScreen) != 0) return;
    [self align];
    NSButton *button = [self.window standardWindowButton:NSWindowZoomButton];
    NSView *container = button.superview;
    if (!container || button.hidden) return;
    NSBitmapImageRep *bitmap = [button bitmapImageRepForCachingDisplayInRect:button.bounds];
    if (!bitmap) return;
    [button cacheDisplayInRect:button.bounds toBitmapImageRep:bitmap];

    // Keep the painted native appearance steady while AppKit tracks the drag.
    NSImage *image = [[NSImage alloc] initWithSize:button.bounds.size];
    [image addRepresentation:bitmap];
    HorizonZoomButtonSnapshot *snapshot = [[HorizonZoomButtonSnapshot alloc] initWithFrame:button.frame];
    snapshot.image = image;
    snapshot.imageScaling = NSImageScaleNone;
    [container addSubview:snapshot positioned:NSWindowAbove relativeTo:button];
    self.zoomSnapshot = snapshot;
    self.snapshotButton = button;
    self.zoomButtonAlpha = button.alphaValue;
    button.alphaValue = 0;
}

- (void)endLiveResize:(NSNotification *)notification {
    HorizonZoomButtonSnapshot *snapshot = self.zoomSnapshot;
    if (!snapshot) return;
    NSButton *button = self.snapshotButton;
    self.zoomSnapshot = nil;
    self.snapshotButton = nil;
    [snapshot removeFromSuperview];
    button.alphaValue = self.zoomButtonAlpha;
    [self align];
}

- (void)align {
    NSWindow *window = self.window;
    if (_aligning || !window || (window.styleMask & NSWindowStyleMaskFullScreen) != 0) return;
    NSButton *close = [window standardWindowButton:NSWindowCloseButton];
    NSView *parent = close.superview;
    if (!parent) return;

    _aligning = YES;
    const CGFloat inset = 14;
    const CGFloat nativeLeft = NSMinX([parent convertRect:close.frame toView:nil]);
    const CGFloat top = NSHeight(window.frame) - inset;
    const BOOL measureSpacing = _closeButton != close;
    _closeButton = close;
    [self observeFrame:parent];
    [self observeFrame:parent.superview];
    [NSAnimationContext beginGrouping];
    NSAnimationContext.currentContext.allowsImplicitAnimation = NO;
    for (NSWindowButton kind = NSWindowCloseButton; kind <= NSWindowZoomButton; kind++) {
        NSButton *button = [window standardWindowButton:kind];
        NSView *container = button.superview;
        if (!container) continue;
        [self observeFrame:button];
        NSRect frame = [container convertRect:button.frame toView:nil];
        NSInteger index = kind - NSWindowCloseButton;
        if (measureSpacing) _leftOffsets[index] = NSMinX(frame) - nativeLeft;
        frame.origin.x = inset + _leftOffsets[index];
        frame.origin.y = top - NSHeight(frame);
        NSPoint origin = [container convertRect:frame fromView:nil].origin;
        if (!NSEqualPoints(button.frame.origin, origin)) [button setFrameOrigin:origin];
        if (button == self.snapshotButton) {
            [self.zoomSnapshot setFrameOrigin:origin];
            button.alphaValue = 0;
        }
        updateInactiveWindowButtonFill(button, !window.isKeyWindow);
    }
    [NSAnimationContext endGrouping];
    _aligning = NO;
}
@end

void horizon_align_window_buttons(void *handle) {
    NSWindow *window = (__bridge NSWindow *)handle;
    static char layoutKey;
    void (^align)(void) = ^{
        HorizonWindowButtonLayout *layout = objc_getAssociatedObject(window, &layoutKey);
        if (!layout) {
            layout = [HorizonWindowButtonLayout new];
            layout.window = window;
            layout.observedViews = [NSHashTable weakObjectsHashTable];
            objc_setAssociatedObject(window, &layoutKey, layout, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
            NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
            [center addObserver:layout selector:@selector(startLiveResize:)
                           name:NSWindowWillStartLiveResizeNotification object:window];
            [center addObserver:layout selector:@selector(endLiveResize:)
                           name:NSWindowDidEndLiveResizeNotification object:window];
        }
        [layout align];
    };
    if (NSThread.isMainThread) align();
    else dispatch_async(dispatch_get_main_queue(), align);
}

static SMAppService *horizonService(void) API_AVAILABLE(macos(13.0)) {
    return [SMAppService daemonServiceWithPlistName:@"dev.icyou.blackhole.horizon.vpn-helper.plist"];
}

int horizon_helper_register(int registerIfNeeded) {
    @autoreleasepool {
        if (@available(macOS 13.0, *)) {
            SMAppService *service = horizonService();
            if (registerIfNeeded && (service.status == SMAppServiceStatusNotRegistered ||
                                      service.status == SMAppServiceStatusNotFound)) {
                NSError *error = nil;
                if (![service registerAndReturnError:&error] && service.status != SMAppServiceStatusRequiresApproval) {
                    return -2;
                }
            }
            switch (service.status) {
                case SMAppServiceStatusEnabled: return 1;
                case SMAppServiceStatusRequiresApproval: return 2;
                case SMAppServiceStatusNotRegistered: return 0;
                case SMAppServiceStatusNotFound: return -2;
            }
        }
        return -1;
    }
}

void horizon_helper_open_settings(void) {
    if (@available(macOS 13.0, *)) {
        [SMAppService openSystemSettingsLoginItems];
    }
}

static NSMutableArray<NSURL *> *scopeList;
static NSString *const bookmarkKey = @"blackhole.security.bookmarks";

static void retainScope(NSURL *url) {
    if ([url startAccessingSecurityScopedResource]) {
        if (!scopeList) scopeList = [NSMutableArray array];
        [scopeList addObject:url];
    }
}

void horizon_restore_bookmarks(void) {
    @autoreleasepool {
        NSArray *entries = [NSUserDefaults.standardUserDefaults arrayForKey:bookmarkKey];
        for (id entry in entries) {
            if (![entry isKindOfClass:NSData.class]) continue;
            BOOL stale = NO;
            NSURL *url = [NSURL URLByResolvingBookmarkData:entry
                                                   options:NSURLBookmarkResolutionWithSecurityScope
                                             relativeToURL:nil
                                       bookmarkDataIsStale:&stale
                                                     error:NULL];
            if (url) retainScope(url);
        }
    }
}

char *horizon_choose_folder(int remember) {
    @autoreleasepool {
        NSOpenPanel *panel = [NSOpenPanel openPanel];
        panel.canChooseDirectories = YES;
        panel.canChooseFiles = NO;
        panel.allowsMultipleSelection = NO;
        panel.prompt = remember ? @"Allow" : @"Choose";
        if ([panel runModal] != NSModalResponseOK || !panel.URL) return NULL;

        NSURL *url = panel.URL;
        if (remember) {
            retainScope(url);
            NSData *bookmark = [url bookmarkDataWithOptions:NSURLBookmarkCreationWithSecurityScope
                         includingResourceValuesForKeys:@[NSURLPathKey] relativeToURL:nil error:NULL];
            if (bookmark) {
                NSUserDefaults *store = NSUserDefaults.standardUserDefaults;
                NSArray *existing = [store arrayForKey:bookmarkKey] ?: @[];
                if (![existing containsObject:bookmark]) {
                    [store setObject:[existing arrayByAddingObject:bookmark] forKey:bookmarkKey];
                }
            }
        }
        const char *path = url.path.UTF8String;
        return path ? strdup(path) : NULL;
    }
}

void horizon_forget_folder(const char *path) {
    @autoreleasepool {
        NSString *target = [NSString stringWithUTF8String:path].stringByStandardizingPath;
        if (!target) return;

        NSUserDefaults *store = NSUserDefaults.standardUserDefaults;
        NSArray *entries = [store arrayForKey:bookmarkKey] ?: @[];
        NSMutableArray *remaining = [NSMutableArray arrayWithCapacity:entries.count];
        NSMutableSet<NSString *> *forgottenPaths = [NSMutableSet setWithObject:target];
        for (id entry in entries) {
            if ([entry isKindOfClass:NSData.class]) {
                NSString *savedPath = [NSURL resourceValuesForKeys:@[NSURLPathKey] fromBookmarkData:entry][NSURLPathKey];
                NSURL *url = [NSURL URLByResolvingBookmarkData:entry
                                                       options:NSURLBookmarkResolutionWithSecurityScope |
                                                               NSURLBookmarkResolutionWithoutUI |
                                                               NSURLBookmarkResolutionWithoutMounting
                                                 relativeToURL:nil
                                           bookmarkDataIsStale:NULL
                                                         error:NULL];
                NSString *resolvedPath = url.path.stringByStandardizingPath;
                BOOL matchesSavedPath = [savedPath isKindOfClass:NSString.class] &&
                    [savedPath.stringByStandardizingPath isEqualToString:target];
                if (matchesSavedPath || [resolvedPath isEqualToString:target]) {
                    if (resolvedPath) [forgottenPaths addObject:resolvedPath];
                    continue;
                }
            }
            [remaining addObject:entry];
        }
        if (remaining.count != entries.count) [store setObject:remaining forKey:bookmarkKey];

        for (NSInteger index = (NSInteger)scopeList.count - 1; index >= 0; index--) {
            NSURL *url = scopeList[index];
            if (![forgottenPaths containsObject:url.path.stringByStandardizingPath]) continue;
            [url stopAccessingSecurityScopedResource];
            [scopeList removeObjectAtIndex:index];
        }
    }
}

void horizon_free_string(char *value) {
    free(value);
}
