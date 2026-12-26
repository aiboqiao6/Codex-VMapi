"""Disposable X11 CLIPBOARD owner for integration tests; dummy text only."""
import ctypes as c
import select
import sys
import time

class Request(c.Structure):
    _fields_ = [('type',c.c_int),('serial',c.c_ulong),('send_event',c.c_int),('display',c.c_void_p),
                ('owner',c.c_ulong),('requestor',c.c_ulong),('selection',c.c_ulong),
                ('target',c.c_ulong),('property',c.c_ulong),('time',c.c_ulong)]
class Notify(c.Structure):
    _fields_ = [('type',c.c_int),('serial',c.c_ulong),('send_event',c.c_int),('display',c.c_void_p),
                ('requestor',c.c_ulong),('selection',c.c_ulong),('target',c.c_ulong),
                ('property',c.c_ulong),('time',c.c_ulong)]
class Event(c.Union):
    _fields_ = [('request',Request),('notify',Notify),('padding',c.c_long*24)]

x=c.CDLL('libX11.so.6')
def function(name, result, arguments):
    value=getattr(x,name);value.restype=result;value.argtypes=arguments;return value
ptr=c.c_void_p; atom=c.c_ulong
display=function('XOpenDisplay',ptr,[c.c_char_p])(b':99')
if not display: raise RuntimeError('X display unavailable')
root=function('XDefaultRootWindow',atom,[ptr])(display)
window=function('XCreateSimpleWindow',atom,[ptr,atom,c.c_int,c.c_int,c.c_uint,c.c_uint,c.c_uint,atom,atom])(display,root,0,0,1,1,0,0,0)
intern=function('XInternAtom',atom,[ptr,c.c_char_p,c.c_int])
clipboard=intern(display,b'CLIPBOARD',0);targets=intern(display,b'TARGETS',0);utf8=intern(display,b'UTF8_STRING',0)
function('XSetSelectionOwner',c.c_int,[ptr,atom,atom,atom])(display,clipboard,window,0)
flush=function('XFlush',c.c_int,[ptr]);flush(display)
assert function('XGetSelectionOwner',atom,[ptr,atom])(display,clipboard)==window
pending=function('XPending',c.c_int,[ptr]);next_event=function('XNextEvent',c.c_int,[ptr,c.POINTER(Event)])
change=function('XChangeProperty',c.c_int,[ptr,atom,atom,atom,c.c_int,c.c_int,ptr,c.c_int])
send=function('XSendEvent',c.c_int,[ptr,atom,c.c_int,c.c_long,c.POINTER(Event)])
fd=function('XConnectionNumber',c.c_int,[ptr])(display)
deadline=time.monotonic()+6
while time.monotonic()<deadline:
    if not pending(display):
        select.select([fd],[],[],0.1);continue
    event=Event();next_event(display,c.byref(event))
    if event.request.type!=30: continue
    request=event.request;prop=request.property or request.target
    supported=True
    if request.target==targets:
        data=(atom*2)(utf8,31);change(display,request.requestor,prop,4,32,0,c.cast(data,ptr),2)
    elif request.target in [utf8,31]:
        data=sys.argv[1].encode('utf-8');change(display,request.requestor,prop,request.target,8,0,c.cast(c.c_char_p(data),ptr),len(data))
    else: supported=False
    response=Event();response.notify=Notify(31,0,0,display,request.requestor,request.selection,request.target,prop if supported else 0,request.time)
    send(display,request.requestor,0,0,c.byref(response));flush(display)
function('XCloseDisplay',c.c_int,[ptr])(display)
