//! Pide algo al servicio, como lo haria la ventana, y escribe la respuesta. Lo usa
//! `scripts/verificar-servicios.ps1`.
//!
//! ```text
//! pedir host_summary
//! pedir set_signaling_url "{'url':'wss://...'}"
//! pedir --por-la-de-la-persona set_signaling_url "{...}"
//! ```
//!
//! Las comillas de dentro van simples: `PowerShell` 5.1 pierde las dobles.

#[cfg(not(windows))]
fn main() {
    eprintln!("solo para Windows");
}

#[cfg(windows)]
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use nexus_host_core::panel::PanelAsk;
    use nexus_host_core::panel_link::Remote;
    use nexus_local_channel::Expected;
    use nexus_local_channel::names::{CORE_SERVICE, PANEL_PIPE};

    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut service = Remote::default();
    if args.first().is_some_and(|a| a == "--por-la-de-la-persona") {
        args.remove(0);
        // Como un programa que se saltara lo que hace la ventana.
        let names = [PANEL_PIPE.to_owned(), PANEL_PIPE.to_owned()];
        service = Remote::new(Expected::Service(CORE_SERVICE.to_owned()), names);
    }
    let command = args.first().ok_or("falta que pedir")?;
    let raw = args.get(1).map_or_else(
        || format!(r#"{{"command":"{command}"}}"#),
        |given| {
            let given = given.replace('\'', "\"");
            format!(r#"{{"command":"{command}","args":{given}}}"#)
        },
    );
    let ask: PanelAsk = serde_json::from_str(&raw)?;
    match service.answer(ask).await {
        Ok(answer) => println!("{answer}"),
        Err(error) => println!("NO {}: {}", error.code, error.message),
    }
    Ok(())
}
