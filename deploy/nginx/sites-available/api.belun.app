server {
    server_name api.belun.app;

    # No record of requests: no access log, and an error log that only takes failures of
    # nginx itself (crit and worse). Rejected (429) and failed (502) requests are logged
    # at "error" and "warn", so they leave nothing either. See README.md for what a crit
    # line can contain.
    access_log off;
    error_log /var/log/nginx/api.belun.app.error crit;

    # Visitor IP from Cloudflare (only trusted on connections from Cloudflare ranges).
    include /etc/nginx/snippets/cloudflare-realip.conf;
    # Only Cloudflare may connect, so its DDoS protection and rate limits cannot be bypassed.
    include /etc/nginx/snippets/cloudflare-only.conf;

    # Per-IP rate limit; the API also limits each route separately.
    limit_req zone=belun_api burst=40 nodelay;
    limit_req_status 429;

    # Let's Encrypt HTTP-01 challenges (renewal uses the webroot authenticator,
    # which keeps working behind the Cloudflare proxy).
    location ^~ /.well-known/acme-challenge/ {
        root /var/www/letsencrypt;
        default_type text/plain;
    }

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $http_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    listen 443 ssl; # managed by Certbot
    ssl_certificate /etc/letsencrypt/live/api.belun.app/fullchain.pem; # managed by Certbot
    ssl_certificate_key /etc/letsencrypt/live/api.belun.app/privkey.pem; # managed by Certbot
    include /etc/letsencrypt/options-ssl-nginx.conf; # managed by Certbot
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem; # managed by Certbot
}
server {
    access_log off;
    error_log /var/log/nginx/api.belun.app.error crit;

    if ($host = api.belun.app) {
        return 301 https://$host$request_uri;
    } # managed by Certbot

    listen 80;
    server_name api.belun.app;
    return 404; # managed by Certbot
}
