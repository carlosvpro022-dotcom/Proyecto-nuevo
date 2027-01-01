//! El Supervisor: pone un agente en el escritorio de la persona, y nada mas.
//!
//! Es el unico que corre como `LocalSystem`, y por eso es el que menos hace (ADR-0026):
//!
//! - **No abre la red** ni lee nada que venga de fuera.
//! - **No recibe ordenes.** Le dice al nucleo que agente hay, y el nucleo no le puede pedir
//!   nada: su lista de mensajes esta vacia.
//! - **Lanza un solo programa**, el que esta a su lado, sin opciones, y solo en la sesion
//!   de la cuenta que se le dijo al instalarlo.
//!
//! Sin nucleo no hay agente: si el nucleo se para, el agente se va.

#[cfg(windows)]
mod agent;
#[cfg(windows)]
mod service;

#[cfg(not(windows))]
fn main() {
    eprintln!("El Supervisor de NEXUS REMOTE solo existe para Windows.");
    std::process::exit(1);
}

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    service::main()
}
