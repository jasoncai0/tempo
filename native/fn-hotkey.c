// A session event tap for the bare Globe/Fn key. Other keys pass through untouched.
#include <ApplicationServices/ApplicationServices.h>
#include <Carbon/Carbon.h>
#include <IOKit/hidsystem/IOLLEvent.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static CFMachPortRef tap;
static bool held, active, forwarded;
static char phases[32];
static size_t count;
static bool testing;

static void setActive(bool next) {
    if (active == next) return;
    active = next;
    if (!testing) puts(next ? "down" : "up");
    else if (count < sizeof(phases) - 1) phases[count++] = next ? 'd' : 'u';
}

static CGEventRef handle(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *context) {
    if (type == kCGEventTapDisabledByUserInput) {
        setActive(false);
        held = forwarded = false;
        if (!testing) {
            puts("unavailable");
            CFRunLoopStop(CFRunLoopGetCurrent());
        }
        return event;
    }
    if (type == kCGEventTapDisabledByTimeout) {
        setActive(false);
        held = forwarded = false;
        if (tap) CGEventTapEnable(tap, true);
        return event;
    }
    bool fnEvent = type == kCGEventFlagsChanged &&
        CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode) == kVK_Function;
    if (!fnEvent) {
        if (held) setActive(false);
        return event;
    }
    CGEventFlags flags = CGEventGetFlags(event);
    if (flags & kCGEventFlagMaskSecondaryFn) {
        if (!held) {
            forwarded = (flags & (kCGEventFlagMaskCommand | kCGEventFlagMaskShift |
                kCGEventFlagMaskControl | kCGEventFlagMaskAlternate)) != 0;
            if (!forwarded) setActive(true);
        }
        held = true;
    } else if (held) {
        held = false;
        setActive(false);
    } else return event;
    return forwarded ? event : NULL;
}

static int exercise(void) {
    testing = true;
    CGEventRef fn = CGEventCreateKeyboardEvent(NULL,kVK_Function,true);
    if (!fn) return 1;
    CGEventSetType(fn, kCGEventFlagsChanged);
    for (int pass = 0; pass < 2; pass++) {
        CGEventSetFlags(fn, kCGEventFlagMaskSecondaryFn);
        if (handle(NULL,kCGEventFlagsChanged,fn,NULL)) return 1;
        if (!active) return 1;
        handle(NULL,kCGEventFlagsChanged,fn,NULL);
        if (pass && (handle(NULL,kCGEventKeyDown,fn,NULL) != fn || active)) return 1;
        CGEventSetFlags(fn, 0);
        handle(NULL,kCGEventFlagsChanged,fn,NULL);
        handle(NULL,kCGEventFlagsChanged,fn,NULL);
    }
    CGEventSetFlags(fn, kCGEventFlagMaskSecondaryFn | kCGEventFlagMaskShift);
    if (handle(NULL,kCGEventFlagsChanged,fn,NULL) != fn) return 1;
    CGEventSetFlags(fn, kCGEventFlagMaskShift);
    if (handle(NULL,kCGEventFlagsChanged,fn,NULL) != fn) return 1;
    CGEventSetFlags(fn, kCGEventFlagMaskSecondaryFn);
    handle(NULL,kCGEventFlagsChanged,fn,NULL);
    if (handle(NULL,NX_SYSDEFINED,fn,NULL) != fn) return 1;
    CGEventSetFlags(fn, 0);
    handle(NULL,kCGEventFlagsChanged,fn,NULL);
    CGEventSetFlags(fn, kCGEventFlagMaskSecondaryFn);
    handle(NULL,kCGEventFlagsChanged,fn,NULL);
    handle(NULL,kCGEventTapDisabledByTimeout,fn,NULL);
    if (active || held) return 1;
    CFRelease(fn);
    return strcmp(phases, "dudududu") == 0 ? 0 : 1;
}

static void parentClosed(CFFileDescriptorRef fd, CFOptionFlags flags, void *ctx) {
    char c;
    if (read(STDIN_FILENO, &c, 1) <= 0) CFRunLoopStop(CFRunLoopGetCurrent());
    else CFFileDescriptorEnableCallBacks(fd, kCFFileDescriptorReadCallBack);
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    if (argc == 2 && !strcmp(argv[1], "--self-test")) return exercise();
    if (argc == 2 && !strcmp(argv[1], "--request-access")) {
        const void *keys[] = {kAXTrustedCheckOptionPrompt}, *values[] = {kCFBooleanTrue};
        CFDictionaryRef opts = CFDictionaryCreate(NULL,keys,values,1,&kCFTypeDictionaryKeyCallBacks,&kCFTypeDictionaryValueCallBacks);
        AXIsProcessTrustedWithOptions(opts);
        CFRelease(opts);
    }
    if (!AXIsProcessTrusted()) { puts("permission"); return 0; }
    CGEventMask mask = CGEventMaskBit(kCGEventFlagsChanged) | CGEventMaskBit(kCGEventKeyDown)
        | CGEventMaskBit(kCGEventKeyUp) | CGEventMaskBit(NX_SYSDEFINED)
        | CGEventMaskBit(kCGEventLeftMouseDown) | CGEventMaskBit(kCGEventRightMouseDown)
        | CGEventMaskBit(kCGEventOtherMouseDown);
    tap = CGEventTapCreate(kCGSessionEventTap,kCGHeadInsertEventTap,kCGEventTapOptionDefault,mask,handle,NULL);
    if (!tap) { puts("permission"); return 0; }
    if (argc == 2 && !strcmp(argv[1], "--probe")) { puts("native"); CFRelease(tap); return 0; }
    CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(NULL,tap,0);
    CFRunLoopAddSource(CFRunLoopGetCurrent(),source,kCFRunLoopCommonModes);
    CFFileDescriptorRef parent = CFFileDescriptorCreate(NULL,STDIN_FILENO,false,parentClosed,NULL);
    CFRunLoopSourceRef input = CFFileDescriptorCreateRunLoopSource(NULL,parent,0);
    CFRunLoopAddSource(CFRunLoopGetCurrent(),input,kCFRunLoopCommonModes);
    CFFileDescriptorEnableCallBacks(parent,kCFFileDescriptorReadCallBack);
    CGEventTapEnable(tap,true);
    puts("native");
    CFRunLoopRun();
    CGEventTapEnable(tap,false);
    CFRelease(input); CFRelease(parent); CFRelease(source); CFRelease(tap);
    return 0;
}
