# Rendimiento: comandos del host, Biblioteca y Programas

## Comandos del host

AXON corre en un contenedor y ejecuta casi todo en el servidor con `nsenter`. Los comandos necesitan lo que define el perfil del usuario (`PATH`, `PNPM_HOME`, `TMPDIR`…), pero cargar el perfil entero en cada uno (`bash -lc`) suma cientos de milisegundos y decenas de procesos.

`src/host-login.ts` carga el perfil una vez por usuario, guarda el resultado y lo restaura en los comandos siguientes:

- **Se verifica antes de usarse.** Variables, funciones exportadas, `umask`, opciones y límites deben quedar idénticos a los de una sesión real. Si algo difiere, los comandos siguen con `bash -lc`.
- **Se actualiza solo.** Al editar `~/.profile`, `~/.bashrc`, `/etc/profile.d` y similares se descarta en el acto. Además se renueva cada 5 minutos.
- **No llega a los procesos con privilegios.** `nsenter` y `runuser` corren como root: el entorno viaja en una sola variable inerte y lo aplica `bash` ya con el usuario final.
- **Tus comandos conservan la sesión completa.** Scripts, instalaciones y proyectos usan `login: true`, así que también ven las funciones sin exportar. Usá esa opción para cualquier comando nuevo que escriba el usuario.

## Escaneo de Biblioteca

`src/library-scan.ts` lee carpetas y archivos en paralelo (hasta 64 operaciones a la vez) y arma la lista en un orden fijo, sin importar qué terminó primero.

- El índice se guarda sólo si algo cambió.
- Los metadatos de archivos nuevos se leen en tandas de hasta 250, con un solo `exiftool` a la vez.
- La vigilancia en vivo cubre hasta 1/8 del máximo de `inotify` del sistema (mínimo 8.192 carpetas, máximo 65.536).

Cada escaneo deja una línea en `docker logs axon`:

```
[library] scan: 75263 items in 1012 ms (lectura 980, vigilancia 21, mayor pausa 48)
```

`lectura` es disco, `vigilancia` es el alta de carpetas nuevas y `mayor pausa` es lo máximo que esperó otro pedido durante el escaneo. Si un escaneo tarda, el número alto dice dónde mirar.

## Inventario de Programas

`src/software-host.py` lee los gestores de paquetes y busca el icono de cada aplicación. Los temas de iconos tienen cientos de carpetas, así que preguntar al disco por cada archivo posible sumaba cientos de miles de consultas.

- **Cada carpeta de iconos se lista una sola vez por lectura** (`folder_names`, `theme_folders`) y sólo se abre lo que existe. El orden de búsqueda no cambia. Si una carpeta no se puede listar, se prueba archivo por archivo.
- **Una sola consulta a `dpkg`** (`package_owners`) para todas las herramientas integradas: cada consulta recorre la base completa, así que cuesta lo mismo por un archivo que por veinte.

Con 2.862 instalaciones, la lectura completa pasó de unos 3,2 s a 0,6 s en el host, con el mismo resultado. La lista de carpetas dura lo que dura la lectura: un icono recién instalado aparece en la siguiente.
