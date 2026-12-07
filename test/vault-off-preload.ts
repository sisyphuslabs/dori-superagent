// bun test loads this first (bunfig.toml): tests read secrets from files only, never the login keychain.
process.env["DORI_VAULT"] = "off";
