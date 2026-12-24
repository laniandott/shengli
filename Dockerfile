FROM nginx:alpine

# 自定义 nginx 配置（支持 webmanifest MIME 与 sw.js 不强缓存）
COPY nginx.conf /etc/nginx/conf.d/default.conf

# 复制运行所需的纯静态文件及 PWA 资源
COPY index.html styles.css algorithm.js app.js manifest.webmanifest sw.js /usr/share/nginx/html/
COPY icons/ /usr/share/nginx/html/icons/

EXPOSE 80
