<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <strong>Español</strong> · <a href="README.fa.md">فارسی</a> · <a href="https://irdcode.github.io/antigravity-context-monitor/">Docs Page</a>
</p>

<p align="center">
  <img src="assets/hero.svg" alt="Antigravity Context Monitor v2.1 — Monitor en tiempo real de ventana de contexto para Google Antigravity Desktop" width="100%">
</p>

# Antigravity Context Monitor

**Monitor en tiempo real de ventana de contexto, guardia de autocompactación (`CHECKPOINT`), desglose de tokens en 7 categorías, telemetría de caché, seguimiento de subagentes aislados y guardia multi-modelo para Google Antigravity Desktop (`v2.1.1`).**

Google Antigravity ejecuta subagentes aislados (`invoke_subagent`) y alterna modelos entre fases en el modo `Orchestrator`, ocultando el medidor de tokens en la interfaz. Sin embargo, guarda el conteo exacto por turno (`input_tokens`, `cache_read_tokens`, `output_tokens`) y los puntos de compactación en `~/.gemini/antigravity/brain/<convId>/.system_generated/logs/transcript.jsonl`.

**`antigravity-context-monitor`** lee únicamente esos archivos locales de forma pasiva y sin llamadas de red, manteniendo tu cuenta 100% segura.

<p align="center">
  <img src="assets/architecture.svg" alt="Arquitectura pasiva de telemetría local en 3 etapas v2.1" width="100%">
</p>

---

## Novedades en v2.1.1 y características principales

- **Notificación nativa de Windows durante Auto-Patch (`v2.1.1`):** En un ciclo real `before-quit-for-update`, `src/post-update-repatch.mjs` muestra una notificación nativa silenciosa con la identidad de Antigravity (`Antigravity is updating` / `Re-applying your mods. Antigravity will reopen automatically.`) justo al cerrar la nueva instancia oficial tras finalizar el instalador — o antes de iniciar el parcheo si no aparece ninguna instancia nueva — con espera acotada para que un fallo nunca retrase el cierre, el reparcheo ni el relanzamiento (nunca se muestra al iniciar el repatcher, en cierres manuales, lanzamientos manuales ni omisiones de pending antiguo).

- **Compatible con Antigravity Desktop `v2.41.3` (Multi-Anchor):** Verificado en vivo en **`v2.41.3`** y retrocompatible con `v2.32.x`–`v2.41.3` (`loadHubWindowUrl` en `v2.34.0+` y ganchos anteriores), con actualización automática por huella `SHA-256` mediante `--if-needed`.
- **Conteo exacto de API + Guardia de autocompactación (`CHECKPOINT`):** Calcula el uso activo directamente desde el último `PLANNER_RESPONSE` (`input_tokens + cache_read_tokens + output_tokens`); separa `Compacts` reales (con historial expandible) de `Rewinds` por reintentos de `step_index`, con umbral adaptativo (`~500k` en `1M`, `840k` en `claude-1m_840k`, `85%` en `200k`/`128k`) y alerta configurable (`30–95%`).
- **36 modelos integrados + autodescubrimiento + límites personalizados:** Cubre `GPT-OSS 120B/20B` (`128k`), `Claude 5.5` (`200k`, `Max` y variantes dinámicas `1M`/`840k`), `Gemini 4 Neon/Carbon/Hydrogen/Argon`, `Gemini 3.x` y modos `Orchestrator` (`1M`), descubre modelos nuevos automáticamente y permite editar límites personalizados en **Settings**.
- **Combobox accesible, carga inicial (`Ctx —`), tema Light/Dark y guardia de login:** Reemplaza por completo `<select>` nativo con un selector ARIA filtrable que nunca se cierra durante el sondeo, sincroniza el tema claro/oscuro de Antigravity, muestra estado de carga (`Ctx —` / `Syncing…`) en el arranque en frío en lugar de un cero falso (y `0 / <tier> · Ready` en sesiones nuevas reales), se oculta en la pantalla de inicio de sesión, mantiene solo un panel abierto a la vez y se cierra con clic fuera o `Escape`.
- **Desglose en 7 categorías e interfaz dual unificada:** Distribuye el 100% del contexto activo entre `System & Rules`, `MCP Servers & Tools`, `Skills & Plugins`, `Files & Codebase`, `Terminal & Tasks`, `Chat Messages` y `Reasoning & Subagents` tanto en la barra superior (**`Alt+C`** / `⌥C`) como en el panel oficial Sidecar.

---

## Inicio rápido (Windows)

1. Requiere **Node.js `>= 20.0.0`**. Clona o descarga el repositorio y haz doble clic en **`Launch-All-Antigravity-Mods.bat`** (verifica Node `>= 20` e instala `@electron/asar` automáticamente si falta).
2. **Modo independiente o con mod hermano (6 archivos de lanzamiento):** Funciona de forma totalmente independiente desde un clon de GitHub sin depender de una carpeta contenedora externa (`Launch-All-Antigravity-Mods.bat`, `Diagnose-All-Antigravity-Mods.bat`, `Restore-All-Antigravity-Mods.bat`, `Enable-AutoPatch.bat`, `Disable-AutoPatch.bat` y `launch-all-antigravity-mods.ps1`). Si colocas el repositorio hermano **`antigravity-persian-rtl`** (`antigravity-rtl`) junto a esta carpeta, los lanzadores detectan ambos mods automáticamente y los aplican en orden de registro (RTL primero y luego Context Monitor).
3. Usa **`Diagnose-All-Antigravity-Mods.bat`** para verificar el estado (`doctor`) y **`Restore-All-Antigravity-Mods.bat`** para revertir a la versión original sin tocar tus chats.
4. **Auto-Patch, notificación de actualización y capas opcionales:** Al aplicar el parche se incrusta el hook de actualización de Electron (`before-quit-for-update` / `will-quit`) junto con el reparcheador en segundo plano (`src/post-update-repatch.mjs`), que muestra una notificación nativa silenciosa de Windows con la identidad de Antigravity al cerrar la nueva instancia oficial tras el instalador — o antes de parchear si no aparece ninguna — en ciclos `before-quit-for-update` (sin retrasar nunca el cierre ni el relanzamiento si falla, y omitida al inicio del repatcher, en cierres manuales o lanzamientos manuales). Las capas de respaldo opcionales (accesos directos silenciosos y tarea `AtLogon`) están **desactivadas por defecto** y solo se activan con **`Enable-AutoPatch.bat`** (opcional `--with-logon-task`) o se desactivan con **`Disable-AutoPatch.bat`**.
5. Atajos dentro de Antigravity: **`Alt+C`** (`⌥C`) abre Context Monitor (clic fuera o **`Escape`** lo cierra); junto con `antigravity-persian-rtl`, solo se abre un panel a la vez, **`Alt+R`** abre el panel RTL y **`Alt+Shift+R`** alterna RTL al instante.

## Comandos CLI (Windows, macOS y Linux)

```bash
npm install --omit=dev
npm run doctor
npm run patch
npm run sync
npm run analyze -- --json
node src/patcher.mjs autopatch status
node src/patcher.mjs autopatch enable   # Activa capas opcionales de acceso directo silencioso (+ --with-logon-task)
node src/patcher.mjs autopatch disable  # Desactiva accesos directos silenciosos y tarea AtLogon
npm run restore
npm test                       # Ejecuta las 31 pruebas automatizadas
```

## Licencia

**GPL-3.0-only** con términos adicionales de atribución — `Copyright (c) 2026 Kiarash Javanbakht (IRDcode)`. Toda copia y toda versión modificada debe seguir siendo código abierto bajo la misma licencia, conservar el archivo [NOTICE](NOTICE) y el crédito del autor, indicar que fue modificada y no usar el nombre del proyecto como propio. Ver [LICENSE](LICENSE), [NOTICE](NOTICE) y [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
