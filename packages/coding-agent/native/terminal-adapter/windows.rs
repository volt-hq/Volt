use std::ffi::c_void;
use std::io::{self, Write};
use std::os::windows::io::{AsRawHandle, RawHandle};

#[repr(C)]
#[derive(Default)]
struct Screen {
    size: [i16; 2],
    cursor: [i16; 2],
    attributes: u16,
    window: [i16; 4],
    maximum: [i16; 2],
}

#[repr(C)]
#[derive(Default, Copy, Clone)]
struct Input {
    kind: u16,
    down: i32,
    repeat: u16,
    key: u16,
    scan: u16,
    ch: u16,
    modifiers: u32,
}

#[link(name = "shell32")]
unsafe extern "system" {
    fn IsUserAnAdmin() -> i32;
}

// Never attach an elevated foreground to a non-elevated user's renderer or vice versa.
pub fn elevated() -> bool {
    unsafe { IsUserAnAdmin() != 0 }
}

unsafe extern "system" fn forward_control(kind: u32) -> i32 {
    // The actual runtime receives the same console events. Let it set the exit status.
    i32::from(kind == 0 || kind == 1)
}

pub fn wait_for_child() -> io::Result<()> {
    unsafe { check(SetConsoleCtrlHandler(forward_control, 1)) }
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn SetConsoleCtrlHandler(handler: unsafe extern "system" fn(u32) -> i32, add: i32) -> i32;
    fn GetConsoleMode(handle: RawHandle, mode: *mut u32) -> i32;
    fn SetConsoleMode(handle: RawHandle, mode: u32) -> i32;
    fn GetConsoleScreenBufferInfo(handle: RawHandle, screen: *mut Screen) -> i32;
    fn GetNumberOfConsoleInputEvents(handle: RawHandle, n: *mut u32) -> i32;
    fn ReadConsoleInputW(handle: RawHandle, events: *mut c_void, n: u32, count: *mut u32) -> i32;
}

fn check(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub struct Terminal {
    input: RawHandle,
    output: RawHandle,
    input_mode: u32,
    output_mode: u32,
    pending: Vec<u16>,
    active: bool,
}

impl Terminal {
    pub fn open() -> io::Result<Self> {
        let mut terminal = Self {
            input: io::stdin().as_raw_handle(),
            output: io::stdout().as_raw_handle(),
            input_mode: 0,
            output_mode: 0,
            pending: Vec::new(),
            active: false,
        };
        // The standard console handles outlive the adapter.
        unsafe {
            check(GetConsoleMode(terminal.input, &mut terminal.input_mode))?;
            check(GetConsoleMode(terminal.output, &mut terminal.output_mode))?;
        }
        terminal.raw()?;
        Ok(terminal)
    }

    pub fn raw(&mut self) -> io::Result<()> {
        self.active = true;
        unsafe {
            // VT input without line editing, echo, quick edit or processed Ctrl+C.
            check(SetConsoleMode(
                self.input,
                (self.input_mode & !0x47) | 0x280,
            ))?;
            check(SetConsoleMode(self.output, self.output_mode | 0x05))
        }
    }

    pub fn restore(&mut self) -> io::Result<()> {
        unsafe {
            check(SetConsoleMode(self.input, self.input_mode))?;
            check(SetConsoleMode(self.output, self.output_mode))?;
        }
        self.active = false;
        Ok(())
    }

    pub fn size(&self) -> io::Result<[u8; 4]> {
        let mut screen = Screen::default();
        unsafe { check(GetConsoleScreenBufferInfo(self.output, &mut screen))? };
        let [left, top, right, bottom] = screen.window;
        let [a, b] = (right - left + 1).to_be_bytes();
        let [c, d] = (bottom - top + 1).to_be_bytes();
        Ok([a, b, c, d])
    }

    pub fn read(&mut self) -> io::Result<Vec<u8>> {
        let mut count = 0;
        unsafe { check(GetNumberOfConsoleInputEvents(self.input, &mut count))? };
        if count == 0 {
            return Ok(Vec::new());
        }
        let mut events = [Input::default(); 512];
        let capacity = count.min(events.len() as u32);
        // INPUT_RECORD is a 4-byte header and a 16-byte union. Read only KEY_EVENT.
        unsafe {
            check(ReadConsoleInputW(
                self.input,
                events.as_mut_ptr().cast(),
                capacity,
                &mut count,
            ))?
        };
        for event in &events[..count as usize] {
            if event.kind == 1 && event.down != 0 && event.ch != 0 {
                let repeat = event.repeat.max(1) as usize;
                if event.ch == 13 && event.modifiers & 0x10 != 0 {
                    for _ in 0..repeat {
                        self.pending.extend("\x1b[13;2u".encode_utf16())
                    }
                } else {
                    self.pending.extend(std::iter::repeat_n(event.ch, repeat));
                }
                if self.pending.len() > 32768 {
                    return Err(io::Error::other("excessive console repeat"));
                }
            }
        }
        let high = if self
            .pending
            .last()
            .is_some_and(|c| (0xd800..=0xdbff).contains(c))
        {
            self.pending.pop()
        } else {
            None
        };
        let bytes = String::from_utf16_lossy(&self.pending).into_bytes();
        self.pending.clear();
        self.pending.extend(high);
        Ok(bytes)
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        if self.active {
            let _ = io::stdout().write_all(super::RESET);
            let _ = self.restore();
        }
    }
}

pub fn suspend() -> bool {
    false
}
