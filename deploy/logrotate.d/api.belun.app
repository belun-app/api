# /etc/logrotate.d/api.belun.app
#
# The nginx error log of api.belun.app (level crit, see deploy/nginx/README.md).
# Rotated once a day; six old files are kept, so a line is deleted about seven days
# after it was written. The file name has no ".log" suffix on purpose: the stock
# /etc/logrotate.d/nginx rule matches /var/log/nginx/*.log, and two rules for one
# file make logrotate fail.
/var/log/nginx/api.belun.app.error {
    daily
    rotate 6
    missingok
    notifempty
    compress
    delaycompress
    create 0640 www-data adm
    sharedscripts
    postrotate
        [ -s /run/nginx.pid ] && kill -USR1 "$(cat /run/nginx.pid)"
    endscript
}
