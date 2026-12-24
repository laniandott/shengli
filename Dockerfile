FROM nginx:alpine

# 仅复制运行所需的纯静态文件
COPY index.html styles.css algorithm.js app.js /usr/share/nginx/html/

EXPOSE 80
