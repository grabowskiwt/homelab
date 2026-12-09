# Lightweight Nginx on Alpine (native ARM64)
FROM nginx:alpine

# index.html etc. to default server directory
COPY index.html style.css app.js /usr/share/nginx/html
COPY assets/ /usr/share/nginx/html/assets/

# Port 80 in Docker internal network
EXPOSE 80
