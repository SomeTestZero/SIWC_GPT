"""Private, one-shot Win32 worker. No desktop capture, clipboard, or command execution."""

import ctypes as C
from ctypes.wintypes import BOOL, DWORD, HANDLE, HWND, LPARAM, LPWSTR, POINT, RECT, UINT, WORD
import json
import struct
import sys
import time
import zlib


class Refused(Exception):
    """Only fixed, non-sensitive messages cross the process boundary."""


def require(condition, message):
    if not condition:
        raise Refused(message)


def image_box(request, width, height):
    if 'crop' not in request:
        return 0, 0, width, height
    crop = request['crop']
    require(isinstance(crop, dict), 'Invalid window crop.')
    box = tuple(crop.get(key) for key in ('x', 'y', 'width', 'height'))
    x, y, w, h = box
    require(all(type(n) is int for n in box) and x >= 0 and y >= 0 and
            w > 0 and h > 0 and x + w <= width and y + h <= height, 'Invalid window crop.')
    return box


def png(bits, stride, box, reject_black=False):
    """Encode only requested pixels of a top-down BGRX DIB. No user-site imports."""
    def chunk(kind, data):
        crc = zlib.crc32(data, zlib.crc32(kind))
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', crc)

    x, y, width, height = box
    header = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    compressed = bytearray()
    has_color = False
    encoder = zlib.compressobj(1)
    row = bytearray(1 + width * 3)  # PNG filter 0
    for i in range(y, y + height):
        pixels = C.string_at(bits + i * stride + x * 4, width * 4)
        row[1::3], row[2::3], row[3::3] = pixels[2::4], pixels[1::4], pixels[0::4]
        if reject_black and not has_color:
            has_color = row.count(0) != len(row)
        compressed.extend(encoder.compress(row))
    if reject_black and not has_color:
        return None
    compressed.extend(encoder.flush())
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', compressed) + chunk(b'IEND', b'')


class Mouse(C.Structure):
    _fields_ = [('dx', C.c_long), ('dy', C.c_long), ('data', DWORD), ('flags', DWORD),
                ('time', DWORD), ('extra', C.c_size_t)]


class Keyboard(C.Structure):
    _fields_ = [('vk', WORD), ('scan', WORD), ('flags', DWORD), ('time', DWORD), ('extra', C.c_size_t)]


class Payload(C.Union):
    _fields_ = [('mouse', Mouse), ('key', Keyboard)]


class Input(C.Structure):
    _anonymous_ = ('payload',)
    _fields_ = [('kind', DWORD), ('payload', Payload)]


class GuiThread(C.Structure):
    _fields_ = [('size', DWORD), ('flags', DWORD), ('active', HWND), ('focus', HWND),
                ('capture', HWND), ('menu', HWND), ('move', HWND), ('caret', HWND), ('rect', RECT)]


CTRL, SHIFT, ALT = 0x11, 0x10, 0x12
MODS = {CTRL, SHIFT, ALT}
# Command means the app's Control equivalent, never VK_LWIN or VK_RWIN.
KEYS = {'CTRL': CTRL, 'CONTROL': CTRL, 'CMD': CTRL, 'COMMAND': CTRL, 'SHIFT': SHIFT, 'ALT': ALT,
        'BACKSPACE': 8, 'TAB': 9, 'ENTER': 13, 'RETURN': 13, 'ESC': 27, 'ESCAPE': 27,
        'SPACE': 32, ' ': 32, 'PAGEUP': 33, 'PGUP': 33, 'PAGEDOWN': 34, 'PGDN': 34,
        'END': 35, 'HOME': 36, 'INSERT': 45, 'INS': 45, 'DELETE': 46, 'DEL': 46}
for vk, direction in enumerate(('LEFT', 'UP', 'RIGHT', 'DOWN'), 37):
    KEYS[direction] = KEYS['ARROW' + direction] = vk
KEYS.update({f'F{i}': 111 + i for i in range(1, 13)})
KEYS.update({char: ord(char) for char in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'})
KEYS.update(dict(zip(';=,-./`[\\]\'', (186, 187, 188, 189, 190, 191, 192, 219, 220, 221, 222))))
SHIFTED = dict(zip('!@#$%^&*():+<_>?~{|}"', '1234567890;=,-./`[\\]\''))
BUTTONS = {'left': (2, 0), 'right': (8, 0), 'middle': (32, 0), 'back': (128, 1), 'forward': (128, 2)}


def key_codes(names, pointer=False):
    require(isinstance(names, list), 'Invalid window keys.')
    codes = []
    for name in names:
        require(isinstance(name, str), 'Invalid window key.')
        name = name.upper() if len(name) == 1 else name.upper().replace('_', '').replace(' ', '')
        if name in SHIFTED:
            name = SHIFTED[name]
            if SHIFT not in codes:
                codes.append(SHIFT)
        require(name in KEYS and KEYS[name] not in codes, 'Unsupported or repeated window key.')
        codes.append(KEYS[name])
    mods = [code for code in codes if code in MODS]
    keys = [code for code in codes if code not in MODS]
    require(len(keys) == (0 if pointer else 1), 'Expected modifiers and one key, or pointer modifiers only.')
    # No Win/Meta, task switching, secure attention, system menus or layout chords.
    require(ALT not in mods or (len(mods) == 1 and (pointer or 37 <= keys[0] <= 40)),
            'System shortcut refused.')
    require(pointer or not ((CTRL in mods and keys[0] == 27) or (SHIFT in mods and keys[0] == 46)),
            'System shortcut refused.')
    return mods + keys


def validate(actions, width, height):
    """Preflight the whole batch before even requesting foreground activation."""
    require(isinstance(actions, list), 'Invalid window action list.')
    plan = []
    for action in actions:
        kind = action['type']
        keys = []
        if kind in ('move', 'drag', 'click', 'double_click', 'scroll'):
            keys = key_codes(action.get('keys', []), pointer=True)
            points = action['path'] if kind == 'drag' else [action]
            require(isinstance(points, list) and points, 'Empty window drag.')
            for point in points:
                x, y = point['x'], point['y']
                require(type(x) is int and type(y) is int and 0 <= x < width and 0 <= y < height,
                        'Point outside the approved client area.')
            if kind == 'click':
                require(action['button'] in BUTTONS, 'Invalid mouse button.')
            if kind == 'scroll':
                require(all(type(action[key]) is int and abs(action[key]) < 2**30
                            for key in ('scroll_x', 'scroll_y')), 'Invalid wheel distance.')
        elif kind == 'keypress':
            keys = key_codes(action['keys'])
        elif kind == 'type':
            action['text'].encode('utf-16-le')  # reject unpaired surrogates before input
        elif kind == 'wait':
            ms = action.get('ms', 1000)
            require(type(ms) in (int, float) and 0 <= ms <= 120000, 'Invalid wait.')
        else:
            require(kind == 'screenshot', 'Unsupported window action.')
        plan.append((action, keys))
    return plan


def key_pair(code, unicode=False):
    # KEYEVENTF_UNICODE emits VK_PACKET, independent of the keyboard layout.
    vk, scan = (0, code) if unicode else (code, 0)
    flags = 4 if unicode else int(33 <= code <= 40 or code in (45, 46))
    return tuple(Input(kind=1, key=Keyboard(vk, scan, flags | up)) for up in (0, 2))


def button_pair(name):
    down, data = BUTTONS[name]
    return tuple(Input(mouse=Mouse(data=data, flags=flag)) for flag in (down, down * 2))


def chord(api, pairs, during=None):
    """Submit taps atomically; unwind even partial SendInput or interrupted drags."""
    if not pairs:
        return during()
    downs, ups = zip(*pairs)
    packet = downs if during else downs + ups[::-1]
    api.check()
    count = api.send(packet)
    try:
        require(count == len(packet), 'SendInput did not accept all events.')
        if during:
            during()
    finally:
        remaining = min(count, 2 * len(downs) - count)
        while remaining:
            released = api.send(ups[:remaining][::-1])  # cleanup must bypass cancellation
            require(released, 'Could not release simulated input.')
            remaining -= released


class Win32:
    def __init__(self):
        import msvcrt
        self.stdin = msvcrt.get_osfhandle(0)
        self.callback = C.WINFUNCTYPE(BOOL, HWND, LPARAM)
        ptr = C.c_void_p

        def bind(dll, **functions):
            library = C.WinDLL(dll, winmode=0x800)  # LOAD_LIBRARY_SEARCH_SYSTEM32
            for name, (result, *args) in functions.items():
                fn = getattr(library, name)
                fn.restype, fn.argtypes = result, args
                setattr(self, name, fn)

        bind('kernel32', PeekNamedPipe=(BOOL, HANDLE, ptr, DWORD, ptr, ptr, ptr),
             OpenProcess=(HANDLE, DWORD, BOOL, DWORD), CloseHandle=(BOOL, HANDLE),
             GetProcessTimes=(BOOL, HANDLE, ptr, ptr, ptr, ptr))
        bind('dwmapi', DwmGetWindowAttribute=(C.c_long, HWND, DWORD, ptr, DWORD))
        bind('user32', SetThreadDpiAwarenessContext=(HANDLE, HANDLE), EnumWindows=(BOOL, self.callback, LPARAM),
             GetWindowThreadProcessId=(DWORD, HWND, ptr), GetClassLongW=(DWORD, HWND, C.c_int),
             GetWindowTextW=(C.c_int, HWND, LPWSTR, C.c_int), GetClassNameW=(C.c_int, HWND, LPWSTR, C.c_int),
             IsWindowVisible=(BOOL, HWND), IsWindowEnabled=(BOOL, HWND), IsIconic=(BOOL, HWND),
             IsHungAppWindow=(BOOL, HWND), GetAncestor=(HWND, HWND, UINT), GetShellWindow=(HWND,),
             GetDpiForWindow=(UINT, HWND), GetClientRect=(BOOL, HWND, ptr), ClientToScreen=(BOOL, HWND, ptr),
             GetForegroundWindow=(HWND,), SetForegroundWindow=(BOOL, HWND), GetGUIThreadInfo=(BOOL, DWORD, ptr),
             WindowFromPoint=(HWND, POINT), GetAsyncKeyState=(C.c_short, C.c_int),
             SetCursorPos=(BOOL, C.c_int, C.c_int), GetCursorPos=(BOOL, ptr),
             SendInput=(UINT, UINT, ptr, C.c_int), PrintWindow=(BOOL, HWND, HANDLE, UINT))
        bind('gdi32', CreateCompatibleDC=(HANDLE, HANDLE), DeleteDC=(BOOL, HANDLE),
             CreateDIBSection=(HANDLE, HANDLE, ptr, UINT, ptr, HANDLE, DWORD),
             SelectObject=(HANDLE, HANDLE, HANDLE), DeleteObject=(BOOL, HANDLE), GdiFlush=(BOOL,))
        require(self.SetThreadDpiAwarenessContext(-4), 'Per-monitor DPI awareness unavailable.')

    def check(self):
        require(self.PeekNamedPipe(self.stdin, None, 0, None, None, None), 'Window operation cancelled.')

    def pause(self, seconds):
        deadline = time.monotonic() + seconds
        while True:
            self.check()
            left = deadline - time.monotonic()
            if left <= 0:
                return
            time.sleep(min(left, 0.02))

    def send(self, events):
        return self.SendInput(len(events), (Input * len(events))(*events), C.sizeof(Input))

    def describe(self, hwnd):
        rect, cloaked, pid = RECT(), DWORD(), DWORD()
        tid = self.GetWindowThreadProcessId(hwnd, C.byref(pid))
        atom = self.GetClassLongW(hwnd, -32)  # GCW_ATOM
        dpi = self.GetDpiForWindow(hwnd)
        require(tid and atom and dpi and self.GetAncestor(hwnd, 2) == hwnd and self.IsWindowVisible(hwnd)
                and self.IsWindowEnabled(hwnd) and not self.IsIconic(hwnd) and not self.IsHungAppWindow(hwnd)
                and self.DwmGetWindowAttribute(hwnd, 14, C.byref(cloaked), 4) == 0 and not cloaked.value
                and self.GetClientRect(hwnd, C.byref(rect)), 'Window unavailable, minimized, or unresponsive.')
        width, height = rect.right, rect.bottom
        require(width > 0 and height > 0 and width * height <= 32_000_000, 'Unsupported client area size.')
        process = self.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
        require(process, 'Cannot verify window process.')
        try:
            created, unused = C.c_uint64(), C.c_uint64()
            require(self.GetProcessTimes(process, C.byref(created), *([C.byref(unused)] * 3)),
                    'Cannot verify window creation time.')
        finally:
            self.CloseHandle(process)
        identity = f'{hwnd}:{tid}:{atom}:{created.value}'
        return dict(id=identity, pid=pid.value, width=width, height=height, dpi=dpi)

    def title(self, hwnd):
        buf = C.create_unicode_buffer(512)
        require(hwnd != self.GetShellWindow() and self.GetClassNameW(hwnd, buf, len(buf)) and
                buf.value not in ('Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', '#32768')
                and self.GetWindowTextW(hwnd, buf, len(buf)) and buf.value.strip(), 'Not an application window.')
        return buf.value

    def entries(self):
        result = []

        @self.callback
        def visit(hwnd, _):
            try:
                title = self.title(hwnd)
                state = self.describe(hwnd)
                result.append(dict(id=state['id'], title=title, pid=state['pid']))
            except Refused:
                pass  # ineligible or disappeared during enumeration
            return True

        require(self.EnumWindows(visit, 0), 'Could not enumerate windows.')
        return result

    def capture(self, hwnd, width, height, box):
        # A fresh, cleared memory DC only. Never fall back to desktop pixels.
        info = struct.pack('<IiiHHIIiiII', 40, width, -height, 1, 32, 0, 0, 0, 0, 0, 0)
        bits = C.c_void_p()
        dc = self.CreateCompatibleDC(None)
        require(dc, 'Cannot create offscreen device context.')
        bitmap = old = None
        try:
            bitmap = self.CreateDIBSection(dc, info, 0, C.byref(bits), None, 0)
            require(bitmap and bits.value, 'Cannot allocate offscreen bitmap.')
            old = self.SelectObject(dc, bitmap)
            require(old, 'Cannot select offscreen bitmap.')
            # PW_RENDERFULLCONTENT can report success with a black DIB. Retry
            # PW_CLIENTONLY alone, never BitBlt the desktop or repeat any input.
            for flags in (3, 1):
                self.check()
                C.memset(bits, 0, width * height * 4)
                if self.PrintWindow(hwnd, dc, flags) and self.GdiFlush():
                    self.check()
                    image = png(bits.value, width * 4, box,
                                reject_black=flags == 3 or box == (0, 0, width, height))
                    if image:
                        return image
            raise Refused('Window does not support offscreen capture or returned a black frame.')
        finally:
            if old:
                self.SelectObject(dc, old)
            if bitmap:
                self.DeleteObject(bitmap)
            self.DeleteDC(dc)


class Window:
    def __init__(self, api, target):
        self.api, self.target = api, target
        self.hwnd = int(target['id'].split(':')[0])
        self.active = False

    def verify(self):
        self.api.check()
        require(self.api.describe(self.hwnd) == self.target, 'Window identity, size or DPI changed. Reselect it.')

    def owns(self, child):
        pid = DWORD()
        return (child and self.api.GetAncestor(child, 2) == self.hwnd and
                self.api.GetWindowThreadProcessId(child, C.byref(pid)) and pid.value == self.target['pid'])

    def guard(self, held=(), keyboard=False):
        api = self.api
        self.verify()
        # Refuse to combine automation with physical modifiers, Win keys or mouse buttons.
        require(not any(api.GetAsyncKeyState(vk) & 0x8000 for vk in (1, 2, 4, 5, 6, SHIFT, CTRL, ALT, 91, 92)
                        if vk not in held), 'Release physical modifiers and mouse buttons first.')
        if not self.active:
            if api.GetForegroundWindow() != self.hwnd:
                require(api.SetForegroundWindow(self.hwnd), 'Focus denied. Bring the selected window forward.')
                api.pause(0.05)
                self.verify()
            self.active = True  # never steal focus back mid-batch
        info = GuiThread(size=C.sizeof(GuiThread))
        require(api.GetGUIThreadInfo(0, C.byref(info)) and info.active == self.hwnd and not (info.flags & 0x1e)
                and (not info.capture or self.owns(info.capture))
                and (self.owns(info.focus) if info.focus else not keyboard)
                and api.GetForegroundWindow() == self.hwnd, 'Selected window lost focus or input ownership.')
        api.check()

    def location(self, point, held, at_cursor=False):
        self.guard(held)
        pos = POINT(point['x'], point['y'])
        require(self.api.ClientToScreen(self.hwnd, C.byref(pos)) and self.owns(self.api.WindowFromPoint(pos)),
                'Pointer target is outside or covered by another window.')
        if at_cursor:
            cursor = POINT()
            require(self.api.GetCursorPos(C.byref(cursor)) and (cursor.x, cursor.y) == (pos.x, pos.y),
                    'Cursor moved or was clipped.')
        self.api.check()
        return pos.x, pos.y

    def move(self, point, held):
        # ClientToScreen + SetCursorPos retain signed physical pixels on every monitor.
        require(self.api.SetCursorPos(*self.location(point, held)), 'Cannot position cursor.')
        self.location(point, held, at_cursor=True)

    def pointer(self, action, keys):
        kind, api = action['type'], self.api
        path = action['path'] if kind == 'drag' else [action]

        def drag():
            held = keys + [1]  # VK_LBUTTON
            for previous, point in zip(path, path[1:]):
                api.pause(0.012)
                self.location(previous, held, at_cursor=True)
                self.move(point, held)

        def perform():
            self.move(path[0], keys)
            if kind == 'drag':
                chord(api, [button_pair('left')], drag)
            elif kind == 'click':
                chord(api, [button_pair(action['button'])])
            elif kind == 'double_click':
                chord(api, [button_pair('left')])
                api.pause(0.03)
                self.location(action, keys, at_cursor=True)
                chord(api, [button_pair('left')])
            elif kind == 'scroll':
                # Positive image y points down, positive Win32 wheel points up.
                for flag, delta in ((0x800, -action['scroll_y']), (0x1000, action['scroll_x'])):
                    if delta:
                        self.location(action, keys, at_cursor=True)
                        require(api.send([Input(mouse=Mouse(data=delta, flags=flag))]), 'Wheel input refused.')

        if keys:
            self.location(path[0], ())
        chord(api, [key_pair(key) for key in keys], perform)

    def run(self, request):
        width, height = self.target['width'], self.target['height']
        box = image_box(request, width, height)
        plan = validate(request['actions'], width, height)
        self.verify()
        for action, keys in plan:
            kind = action['type']
            if kind == 'wait':
                self.api.pause(action.get('ms', 1000) / 1000)
                continue
            if kind == 'screenshot':
                continue  # one image, always at the end of the batch
            if kind == 'keypress':
                self.guard(keyboard=True)
                chord(self.api, [key_pair(key) for key in keys])
            elif kind == 'type':
                for unit, in struct.iter_unpack('<H', action['text'].encode('utf-16-le')):
                    self.guard(keyboard=True)
                    chord(self.api, [key_pair(unit, unicode=True)])
            else:
                self.pointer(action, keys)
            self.api.pause(0.03)
        self.verify()
        data = self.api.capture(self.hwnd, width, height, box)
        self.verify()
        return dict(fullWidth=width, fullHeight=height, width=box[2], height=box[3]), data


def main():
    mode, = sys.argv[1:]
    line = sys.stdin.buffer.readline(4 * 1024 * 1024)
    require(line.endswith(b'\n'), 'Invalid window request.')
    request = json.loads(line)
    api = Win32()
    api.check()
    if mode == 'list':
        return api.entries(), b''
    if mode == 'open':
        hwnd = int(request['id'].split(':')[0])
        target = api.describe(hwnd)
        require(request == dict(id=target['id'], pid=target['pid'], title=api.title(hwnd)),
                'Window changed since selection. Refresh the list.')
        return target, b''
    require(mode == 'run', 'Unknown window operation.')
    return Window(api, request['target']).run(request)


if __name__ == '__main__':
    try:
        metadata, data = main()
    except Refused as error:
        print(json.dumps({'error': str(error)}))
        sys.exit(1)
    except Exception:
        print(json.dumps({'error': 'Invalid request or Windows API failure.'}))
        sys.exit(1)
    sys.stdout.buffer.write(json.dumps(metadata).encode('ascii') + b'\n')
    sys.stdout.buffer.write(data)
