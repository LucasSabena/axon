# Rendimiento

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

## Biblioteca en el navegador

La lista completa (77.000 archivos) pesa unos 2,3 MB comprimida. Antes se bajaba y se procesaba entera en cada visita, incluso para mostrar otra pantalla.

- **Sincronización por partes** (`src/library-sync.ts`, `public/library-store.js`). El índice se reparte en 512 partes con una firma cada una. El navegador guarda su copia (IndexedDB), manda sus firmas a `POST /api/library/sync` y recibe sólo las partes que cambiaron. Sin cambios son 258 bytes. La copia se borra al cerrar sesión.
- **Es una lectura, aunque sea `POST`** (las firmas no entran en una URL). `isReadOnlyPost` en `src/platform/audit.ts` la deja fuera del Historial y evita que dispare una lectura de discos. Si agregás otra consulta así, sumala ahí.
- **Sólo se dibuja lo que se ve** (`public/library-grid.js`). La posición de cada mes se calcula con aritmética, sin medir el DOM. En un desplazamiento rápido las miniaturas se piden recién al frenar.
- **La preparación se reparte en turnos** para no trabar la página.

## Arranque

- **Los archivos del panel no se vuelven a pedir** (`src/static-cache.ts`): los que llevan `?v=` con la firma correcta se guardan para siempre en el navegador; una firma vieja o inventada no se guarda.
- **El service worker no toca lo versionado** (`public/sw.js`). Antes pedía todo el código sin usar la copia del navegador: cada visita bajaba 662 KB en 143 pedidos; ahora, 28 KB en 26. Sólo se ocupa de la pantalla sin conexión y de lo que no lleva `?v=`.
- **La primera visita no se recarga sola.** El service worker toma el control apenas se instala; la página sólo se recarga si ya la controlaba uno anterior, o si aceptaste el aviso de versión nueva. Antes borraba lo que estabas escribiendo en el ingreso.
- **Las piezas bajan en paralelo** con la confirmación de la sesión, o mientras se escribe la contraseña (`AxonAssets.warm`).
- **Cada pantalla pide lo suyo.** Lo que necesita una sola sección va dentro de `AxonWhen(['files'], () => …)`, que corre la primera vez que se abre. No agregues consultas a `axon:authenticated` si no son para todas.
- **Los discos se consultan sólo donde se muestran** (`inUse` en `public/host-storage.js`).

## Terminal y logs en vivo

`src/socket-pump.ts` lleva la salida de un proceso al navegador al ritmo en que éste la lee. En Bun, `send()` devuelve `-1` cuando el mensaje quedó en cola y la conexión todavía no lo despachó: **no se perdió nada**. La versión anterior lo tomaba como un error y dejaba de leer, así que la terminal se congelaba con salidas largas sobre una conexión lenta. Ahora espera el evento `drain` y sigue.

Los mensajes de 1 KB o más viajan comprimidos; el eco de una tecla, no.
