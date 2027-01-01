//! Contesta lo que Tailscale, para probar el instalador donde no lo hay. Apunta lo que le
//! piden en `pedido.txt`, a su lado. Con un archivo `funnel` al lado, dice que esta abierto
//! a Internet.

fn main() -> std::io::Result<()> {
    use std::io::Write as _;

    let me = std::env::current_exe()?;
    let args = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
    let asked = me.with_file_name("pedido.txt");
    let before = std::fs::read_to_string(&asked).unwrap_or_default();
    let mut log = std::fs::File::options()
        .create(true)
        .append(true)
        .open(asked)?;
    writeln!(log, "{args}")?;
    match args.as_str() {
        "status --json" => println!(r#"{{"Self":{{"DNSName":"mi-pc.tail0000.ts.net."}}}}"#),
        "serve status --json" if me.with_file_name("funnel").exists() => {
            println!(r#"{{"AllowFunnel":{{"mi-pc.tail0000.ts.net:443":true}}}}"#);
        }
        "serve status --json" if before.contains("serve --bg 8443") => {
            println!(r#"{{"Web":{{"x":{{"Proxy":"http://127.0.0.1:8443"}}}}}}"#);
        }
        "serve status --json" => println!("{{}}"),
        _ => {}
    }
    Ok(())
}
