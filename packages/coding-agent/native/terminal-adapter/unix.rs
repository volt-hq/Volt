use std::ffi::c_int;
use std::io::{self, Read, Write};

unsafe extern "C" {
    fn volt_init() -> c_int;
    fn volt_mode(raw: c_int) -> c_int;
    fn volt_size(dimensions: *mut u16) -> c_int;
    fn volt_signal() -> c_int;
    fn volt_suspend() -> c_int;
    fn volt_ready() -> c_int;
}

pub struct Terminal {
    active: bool,
}

impl Terminal {
    pub fn open() -> io::Result<Self> {
        // The foreground thread owns the terminal and the single saved mode.
        if unsafe { volt_init() } < 0 {
            return Err(io::Error::last_os_error());
        }
        let mut terminal = Self { active: false };
        terminal.raw()?;
        Ok(terminal)
    }

    pub fn signals(&mut self) -> io::Result<()> {
        // Restore on the main thread. Signal handlers only record the request.
        match unsafe { volt_signal() } {
            0 => Ok(()),
            -1 => {
                self.restore()?;
                if !suspend() {
                    return Err(io::Error::last_os_error());
                }
                self.raw()
            }
            _ => Err(io::Error::other("terminal interrupted")),
        }
    }

    pub fn raw(&mut self) -> io::Result<()> {
        if unsafe { volt_mode(1) } < 0 {
            return Err(io::Error::last_os_error());
        }
        self.active = true;
        Ok(())
    }

    pub fn restore(&mut self) -> io::Result<()> {
        if unsafe { volt_mode(0) } < 0 {
            return Err(io::Error::last_os_error());
        }
        self.active = false;
        Ok(())
    }

    pub fn size(&self) -> io::Result<[u8; 4]> {
        let mut dimensions = [0; 2];
        // volt_size writes exactly two unsigned shorts.
        if unsafe { volt_size(dimensions.as_mut_ptr()) } < 0 {
            return Err(io::Error::last_os_error());
        }
        let [a, b] = dimensions[0].to_be_bytes();
        let [c, d] = dimensions[1].to_be_bytes();
        Ok([a, b, c, d])
    }

    pub fn read(&mut self) -> io::Result<Vec<u8>> {
        match unsafe { volt_ready() } {
            0 => Ok(Vec::new()),
            -1 => Err(io::Error::last_os_error()),
            _ => {
                let mut data = [0; 8192];
                let n = io::stdin().read(&mut data)?;
                if n == 0 {
                    return Err(io::Error::other("terminal closed"));
                }
                Ok(data[..n].to_vec())
            }
        }
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        if self.active {
            let _ = self.restore();
            let _ = io::stdout().write_all(super::RESET);
        }
    }
}

pub fn suspend() -> bool {
    unsafe { volt_suspend() == 0 }
}
