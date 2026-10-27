# Operator TLS material — deliberately empty in the repo

nginx in the `web` container reads certificate files from `/etc/nginx/ssl/`
(this directory, bind-mounted). Nothing here is referenced unless you add a
TLS `server {}` block to `docker/web/conf.d/nginx.conf` — plain HTTP on 8080
works without any files in this directory.

Typical layout when you do turn on TLS:

```
web/ssl/fullchain.pem   # cert chain, or a per-hostname directory
web/ssl/privkey.pem     # private key — NEVER commit, gitignored below
```

`docker/.gitignore` keeps everything except this README out of Git: private
keys must never reach the repo. ACME/certbot-style workflows can mount their
own paths instead if you prefer.
