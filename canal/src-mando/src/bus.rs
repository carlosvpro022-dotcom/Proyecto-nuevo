use std::mem::size_of;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows::Win32::Devices::DeviceAndDriverInstallation::*;
use windows::Win32::Foundation::*;
use windows::Win32::Storage::FileSystem::*;
use windows::Win32::System::IO::{DeviceIoControl, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Threading::CreateEventW;
use windows::core::{GUID, PCWSTR, Result};
const BUS: GUID = GUID::from_u128(0x96E42B22_F5E9_42F8_B043_ED0F932F014F);
#[repr(C)] #[derive(Clone, Copy, Default, Debug)]
pub struct Report { pub buttons: u16, pub lt: u8, pub rt: u8, pub lx: i16, pub ly: i16, pub rx: i16, pub ry: i16 }
#[repr(C)] struct Two { size: u32, serial: u32 }
#[repr(C)] struct Plug { size: u32, serial: u32, kind: i32, vendor: u16, product: u16 }
#[repr(C)] struct Submit { size: u32, serial: u32, report: Report }
pub struct Bus(OwnedHandle, OwnedHandle);
impl Bus {
    pub fn open() -> Result<Self> { unsafe {
        let set = SetupDiGetClassDevsW(Some(&BUS), None, None, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE)?;
        let mut data = SP_DEVICE_INTERFACE_DATA { cbSize: size_of::<SP_DEVICE_INTERFACE_DATA>() as u32, ..Default::default() };
        SetupDiEnumDeviceInterfaces(set, None, &BUS, 0, &mut data)?;
        let mut buf = [0u64; 200];
        let d = buf.as_mut_ptr().cast::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>();
        (*d).cbSize = size_of::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>() as u32;
        SetupDiGetDeviceInterfaceDetailW(set, &data, Some(d), 1600, None, None)?;
        let h = CreateFileW(PCWSTR((&raw const (*d).DevicePath).cast()), (GENERIC_READ | GENERIC_WRITE).0, FILE_SHARE_READ | FILE_SHARE_WRITE, None, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, None)?;
        let _ = SetupDiDestroyDeviceInfoList(set);
        let e = CreateEventW(None, true, false, None)?;
        let b = Self(OwnedHandle::from_raw_handle(h.0), OwnedHandle::from_raw_handle(e.0));
        b.io(0x2AA00C, &Two { size: 8, serial: 1 })?;
        Ok(b)
    } }
    fn io<T>(&self, code: u32, v: &T) -> Result<()> { unsafe {
        let h = HANDLE(self.0.as_raw_handle());
        let mut o = OVERLAPPED { hEvent: HANDLE(self.1.as_raw_handle()), ..Default::default() };
        if let Err(e) = DeviceIoControl(h, code, Some(std::ptr::from_ref(v).cast()), size_of::<T>() as u32, None, 0, None, Some(&mut o)) {
            if e.code() != ERROR_IO_PENDING.to_hresult() { return Err(e); }
        }
        let mut n = 0; GetOverlappedResult(h, &o, &mut n, true)
    } }
    pub fn plug(&self, serial: u32) -> Result<()> { self.io(0x2AA004, &Plug { size: 16, serial, kind: 0, vendor: 0x045E, product: 0x028E }) }
    pub fn ready(&self, serial: u32) -> Result<()> { self.io(0x2AA010, &Two { size: 8, serial }) }
    pub fn unplug(&self, serial: u32) -> Result<()> { self.io(0x2AA008, &Two { size: 8, serial }) }
    pub fn send(&self, serial: u32, report: Report) -> Result<()> { self.io(0x2AA808, &Submit { size: 20, serial, report }) }
}
