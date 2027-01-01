//! Pone NEXUS REMOTE como servicios de Windows (ADR-0026), lo actualiza y lo quita.
//!
//! ```text
//! nexus-instalador instalar
//! nexus-instalador quitar
//! ```
//!
//! El equipo sigue siendo el mismo: los dispositivos ya emparejados no notan el cambio. Lo
//! que guardaba la aplicacion no se toca, y si algo sale mal se deja todo como estaba.

#![forbid(unsafe_code)]

#[cfg(any(windows, test))]
mod data;
#[cfg(windows)]
mod programs;
#[cfg(windows)]
mod steps;
#[cfg(any(windows, test))]
#[cfg_attr(not(windows), allow(dead_code))]
mod tailnet;

#[cfg(not(windows))]
fn main() {
    eprintln!("El instalador de NEXUS REMOTE solo existe para Windows.");
    std::process::exit(1);
}

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    steps::main()
}
