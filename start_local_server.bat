@echo off
cd /d "%~dp0"
start "Graf Dijkstra Server" /min py -m http.server 8000 --bind 127.0.0.1
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:8000/visualisasi_topologi_graf_rute_dijkstra_palembang.html"
