@echo off
REM Compila la app de Next.js dentro de Docker y la levanta en un contenedor.
REM Uso: run.bat [puerto]     (por defecto 3000)
setlocal

cd /d "%~dp0"

set "IMAGE=steelspikes"
set "CONTAINER=steelspikes"
set "PORT=%~1"
if "%PORT%"=="" set "PORT=3000"
if "%INSECURE_COOKIES%"=="" set "INSECURE_COOKIES=0"
set "DOCKER_BUILDKIT=1"

echo ==^> Compilando y construyendo imagen %IMAGE%
docker build --progress=plain -t %IMAGE% .
if errorlevel 1 goto :error

echo ==^> Reiniciando contenedor %CONTAINER%
docker rm -f %CONTAINER% >nul 2>&1
if not exist data mkdir data

docker run -d --name %CONTAINER% --restart unless-stopped -p %PORT%:3000 -v "%CD%\data:/app/data" -e INSECURE_COOKIES=%INSECURE_COOKIES% %IMAGE%
if errorlevel 1 goto :error

echo ==^> Listo: http://localhost:%PORT%
echo     Logs:    docker logs -f %CONTAINER%
echo     Detener: docker rm -f %CONTAINER%
exit /b 0

:error
echo ERROR: fallo el paso anterior.
exit /b 1
