// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // An agent started this executable to use the simulation tools: serve them over stdio and exit
    // without opening a window. (Agents only run on desktop.)
    #[cfg(desktop)]
    if astra_node::astra_runtime::thermal::serve_mcp_if_asked() {
        return;
    }
    astra_desktop_lib::run()
}
