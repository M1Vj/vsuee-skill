# Security Policy

## Supported Versions

| Version | Supported          |
| :------ | :----------------- |
| 1.x.x   | :white_check_mark: |

---

## Security Architecture & Threat Model

`vsuee` is designed with a defense-in-depth approach for handling student authentication:

1. **Local-Only Storage**: All configuration, session cookies, and encrypted secrets are stored locally at `~/.config/vsuee/`. The tool does not use any third-party backend, cloud database, or analytics service.
2. **Saved Password Encryption.** Version 2 uses AES-256-GCM with a key derived via HKDF-SHA-256 from a random 32-byte secret in `~/.config/vsuee/machine.key`. Copying `session.json` alone leaves the password encrypted. Anyone with read access to both files can decrypt it. Session cookies and the Moodle sesskey are stored as plaintext in `session.json` and should be treated as sensitive. Legacy passwords use the previous hostname-and-username key until the next session save upgrades them.
3. **File Permissions.** On POSIX systems, the configuration directory is created with mode `0700` and the key, session, and snapshot files with mode `0600`.
4. **Credential Masking.** Plaintext passwords are never printed to terminal logs, diff reports, stdout, or JSON dumps. Plain-text `vsuee status` redacts the Moodle sesskey. `vsuee status --json` and `vsuee session get` can expose session secrets.
5. **No Password Storage Requirement**: Users who prefer not to store credentials can use `vsuee login --no-save-credentials` or supply session cookies directly via `vsuee session set <cookie>`.

---

## Reporting a Vulnerability

If you discover a security vulnerability or sensitive information exposure in `vsuee`, please report it responsibly:

1. **Do not create a public GitHub issue.**
2. Send an email to the maintainer with:
   - Description of the vulnerability
   - Steps to reproduce
   - Potential impact
3. You will receive an acknowledgment within 48 hours. A fix will be developed and released promptly.
