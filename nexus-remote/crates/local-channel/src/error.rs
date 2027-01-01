//! Lo que puede salir mal en el canal.

/// Resultado de una operacion del canal.
pub type ChannelResult<T> = Result<T, ChannelError>;

/// Fallo del canal. Ninguno cita el contenido de un mensaje.
#[derive(Debug, thiserror::Error)]
pub enum ChannelError {
    /// El sistema no dejo leer, escribir o abrir.
    #[error("fallo del sistema en el canal local: {0}")]
    Io(#[from] std::io::Error),

    /// El mensaje pasa del maximo de este canal, o esta vacio.
    #[error("mensaje de {size} bytes; el canal admite de 1 a {limit}")]
    Size {
        /// Lo que decia ocupar.
        size: u64,
        /// Lo maximo que se admite.
        limit: u32,
    },

    /// No es un mensaje de la lista de este canal.
    #[error("mensaje que no esta en la lista de este canal")]
    Unknown,

    /// El otro extremo se fue a mitad de un mensaje.
    #[error("el canal se corto a mitad de un mensaje")]
    Truncated,

    /// Un fallo anterior dejo el canal a medias y ya no se puede seguir.
    #[error("el canal quedo inservible por un fallo anterior")]
    Broken,

    /// El nombre del canal o la cuenta no tienen la forma debida.
    #[error("nombre o cuenta no validos")]
    Name,

    /// Al otro lado no esta quien debe.
    #[error("al otro lado esta el proceso {pid}, que no es quien se esperaba")]
    Stranger {
        /// El proceso que se encontro.
        pid: u32,
    },
}
