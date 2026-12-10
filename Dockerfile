# --- build the React frontend ---
FROM node:22-slim AS frontend
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# --- build the backend (also used to run the test suite) ---
FROM node:22-slim AS backend
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm ci
COPY backend/ ./
COPY data.csv /app/data.csv
RUN npm run build

# --- runtime: backend serves the API, WebSocket and the built frontend ---
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production STATIC_DIR=/app/public PORT=3000
COPY backend/package*.json ./
RUN npm ci --omit=dev
COPY --from=backend /app/backend/dist ./dist
COPY --from=frontend /app/frontend/dist ./public
EXPOSE 3000
CMD ["node", "dist/index.js"]
