// The microphone plugin (voice/termic_pcm.c) goes into the binary when the
// release script built one for this target (scripts/build-termic-server.mjs,
// TERMIC_VOICE_PLUGIN). Without it the server simply offers no voice.
fn main() {
    println!("cargo:rerun-if-env-changed=TERMIC_VOICE_PLUGIN");
    println!("cargo:rustc-check-cfg=cfg(voice_plugin)");
    if let Ok(p) = std::env::var("TERMIC_VOICE_PLUGIN") {
        if !p.is_empty() {
            println!("cargo:rerun-if-changed={p}");
            println!("cargo:rustc-env=TERMIC_VOICE_PLUGIN={p}");
            println!("cargo:rustc-cfg=voice_plugin");
        }
    }
}
