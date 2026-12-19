"""python -B -m unittest pi/test/test_computer_window.py. No interaction with user windows."""
import ctypes as C
import importlib.util
import pathlib
import struct
import sys
import unittest
import zlib


spec = importlib.util.spec_from_file_location('window_worker', pathlib.Path(__file__).resolve().parents[1] / 'pi-computer-use' / 'window.py')
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)


class WindowTests(unittest.TestCase):
    def test_png_crop_bgrx_no_neighbouring_pixels(self):
        pixels = C.create_string_buffer(bytes([255, 0, 0, 8, 0, 255, 0, 7, 0, 0, 255, 6, 0, 0, 0, 5]))
        box = w.image_box({'crop': {'x': 1, 'y': 0, 'width': 1, 'height': 2}}, 2, 2)
        image = w.png(C.addressof(pixels), 8, box)
        self.assertEqual(struct.unpack_from('>II', image, 16), (1, 2))
        self.assertEqual(zlib.decompress(image[41:]), bytes([0, 0, 255, 0, 0, 0, 0, 0]))
        for x in (-1, 2, True, 1.5):
            with self.assertRaises(w.Refused):
                w.image_box({'crop': {'x': x, 'y': 0, 'width': 1, 'height': 2}}, 2, 2)

    def test_validate_before_input(self):
        for keys in (['win', 'r'], ['alt', 'tab'], ['alt', 'f4'], ['ctrl', 'alt', 'del'], ['shift', 'del'], ['ctrl', 'esc']):
            with self.assertRaises(w.Refused):
                w.key_codes(keys)
        self.assertEqual(w.key_codes(['command', 'a']), [17, 65])
        self.assertEqual(w.key_codes(['arrow_down']), [40])
        for action in ({'type': 'move', 'x': -1, 'y': 5}, {'type': 'click', 'x': 50, 'y': 1, 'button': 'left'},
                       {'type': 'drag', 'path': [{'x': 1, 'y': 1}, {'x': 2, 'y': 50}]}, {'type': 'bad'}):
            with self.assertRaises(w.Refused):
                w.validate([{'type': 'type', 'text': 'test'}, action], 50, 50)

    def test_unwind_when_drag_or_partial_send_fails(self):
        class Api:
            def __init__(self, partial=False):
                self.sent, self.partial = [], partial

            def check(self):
                pass

            def send(self, packets):
                delivered = packets[:1] if self.partial else packets
                self.sent.extend(p.mouse.flags for p in delivered)
                return len(delivered)
        api = Api()

        def abort():
            raise w.Refused('aborted')
        with self.assertRaises(w.Refused):
            w.chord(api, [w.button_pair('left')], abort)
        self.assertEqual(api.sent, [2, 4])
        api = Api(True)
        with self.assertRaises(w.Refused):
            w.chord(api, [w.button_pair('left'), w.button_pair('right')])
        self.assertEqual(api.sent, [2, 4])

    def test_dpi_and_focus_change_fail_closed(self):
        target = {'id': '500:99', 'pid': 42, 'dpi': 144, 'width': 640, 'height': 480}

        class Api:
            def check(self):
                pass

            def describe(self, hwnd):
                return dict(target, dpi=self.dpi)

            def GetAsyncKeyState(self, key):
                return 0

            def GetForegroundWindow(self):
                return 501

            def SetForegroundWindow(self, hwnd):
                return False
        api = Api()
        window = w.Window(api, target)
        api.dpi = 120
        with self.assertRaisesRegex(w.Refused, 'DPI'):
            window.run({'actions': []})
        api.dpi = 144
        with self.assertRaisesRegex(w.Refused, 'Focus denied'):
            window.run({'actions': [{'type': 'type', 'text': 'test'}]})

    @unittest.skipUnless(sys.platform == 'win32', 'Win32 only')
    def test_private_nonactivating_win32_fixture(self):
        # Off-screen STATIC control, no input. Never enumerate or capture other windows.
        api = w.Win32()
        api.check = lambda: None  # no Node parent in this test
        user = C.WinDLL('user32', winmode=0x800)
        user.CreateWindowExW.restype = w.HWND
        user.CreateWindowExW.argtypes = [w.DWORD, w.LPWSTR, w.LPWSTR, w.DWORD, *([C.c_int]*4), *([w.HANDLE]*4)]
        user.DestroyWindow.argtypes = [w.HWND]
        hwnd = user.CreateWindowExW(0x08000080, 'STATIC', 'Synthetic Pi fixture', 0x90000000,
                                    -24000, -24000, 200, 100, None, None, None, None)
        self.assertTrue(hwnd)
        try:
            target = api.describe(hwnd)
            self.assertEqual(api.title(hwnd), 'Synthetic Pi fixture')
            frame, img = w.Window(api, target).run({'actions': [{'type': 'screenshot'}],
                                                     'crop': {'x': 10, 'y': 10, 'width': 120, 'height': 60}})
            self.assertEqual((frame['width'], frame['height']), (120, 60))
            self.assertEqual(struct.unpack_from('>II', img, 16), (120, 60))
            self.assertGreater(len(set(zlib.decompress(img[41:]))), 1)
        finally:
            user.DestroyWindow(hwnd)


if __name__ == '__main__':
    unittest.main()
