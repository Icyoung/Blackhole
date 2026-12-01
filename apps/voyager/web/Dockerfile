FROM nginx:alpine
COPY apps/voyager/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY apps/shell/dist /usr/share/nginx/html
EXPOSE 80
