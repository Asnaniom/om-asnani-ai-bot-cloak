# Linux VM dashboard deployment handoff

This is a preparation path for an Ubuntu 24.04 x86_64 VM. Linux Cloak startup and Zoom admission have **not** yet been validated in this repository. Provisioning, private configuration, and migration of user data are separate tasks. Do not start a second manager against the same `bridge/data` directory.

Build the source archive on the development machine:

```sh
python3 scripts/linux/package-source.py /tmp/cloak-dashboard-source.tar.gz
tar -tzf /tmp/cloak-dashboard-source.tar.gz | sort
```

The archive uses an explicit source allowlist. It excludes `.env`, `bridge/data`, `profiles`, `browser-cache`, `.local`, `knowledge`, `vector_store`, virtual environments, and installed packages. Transfer any approved configuration and knowledge separately using a private channel; do not put them in this archive. The archive includes `.env.example` and `webinar_messages.yaml.example` as blank templates.

On the VM, provision Node.js 22+, Python 3.13, `xvfb`, `xauth`, and the operating-system libraries required by Cloak's Linux x64 Chromium. Use a non-root service user with a writable application directory. After unpacking, run `npm run setup` as that user; it installs locked Node/Python dependencies and downloads the pinned Cloak browser. Confirm the downloaded Linux binary and run a blank browser preflight before any Zoom join. The existing macOS LaunchAgent does not apply to Linux.

Render [`scripts/linux/cloak-dashboard.service`](../scripts/linux/cloak-dashboard.service) with the absolute non-root user name, application directory, and Node executable path in place of `@RUN_USER@`, `@APP_ROOT@`, and `@NODE_BIN@`. Install it in `/etc/systemd/system/` and start it with `systemctl`. Its `xvfb-run` wrapper supplies a display to the headed Cloak preflight and to child browser workers; systemd controls the whole process group. `start-dashboard.cjs` still performs the blank same-process Cloak preflight and blocks Add Bot if it fails. The service binds the dashboard to `127.0.0.1:8011` only.

Access the dashboard through an SSH tunnel, for example `ssh -N -L 8011:127.0.0.1:8011 USER@VM`. Do not expose port 8011 publicly. Inspect `/api/runtime` through the tunnel for `joinReadiness.ok`, then test browser admission with a designated webinar under the normal acceptance plan. Six concurrent admissions are unproven; measure browser CPU/memory and delivery behavior before treating the VM size as adequate.
