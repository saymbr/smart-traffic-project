FROM nginx:1.27-alpine

# Aligné sur le port 8501 déclaré dans le docker-compose de l'équipe (Étudiant 1)
RUN printf 'server {\n\
    listen 8501;\n\
    server_name _;\n\
    root /usr/share/nginx/html;\n\
    index index.html;\n\
    gzip on;\n\
    gzip_types text/plain text/css application/javascript application/json image/svg+xml;\n\
    location / {\n\
        try_files $uri $uri/ /index.html;\n\
    }\n\
}\n' > /etc/nginx/conf.d/default.conf

COPY index.html style.css app.js /usr/share/nginx/html/
COPY assets /usr/share/nginx/html/assets

EXPOSE 8501

CMD ["nginx", "-g", "daemon off;"]
