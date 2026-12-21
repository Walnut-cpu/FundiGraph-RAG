@echo off
setlocal
set "NEO4J_DIR=D:\Software\neo4j-community-5.26.28"
set "JAVA_EXE=D:\Software\JAVA21\bin\java.exe"
if not exist "%JAVA_EXE%" set "JAVA_EXE=java"
if not exist "%NEO4J_DIR%\lib\neo4j-server-5.26.28.jar" (
  echo Neo4j was not found at %NEO4J_DIR%.
  echo Please edit NEO4J_DIR in this file to your Neo4j folder.
  pause
  exit /b 1
)
curl -s -m 2 -o nul http://127.0.0.1:7474/ >nul 2>&1
if not errorlevel 1 (
  echo Neo4j is already running on http://localhost:7474
  exit /b 0
)
start "" /min "%JAVA_EXE%" -cp "%NEO4J_DIR%\lib\*;%NEO4J_DIR%\plugins\*" org.neo4j.server.CommunityEntryPoint --home-dir="%NEO4J_DIR%" --config-dir="%NEO4J_DIR%\conf" > "%NEO4J_DIR%\logs\launch-console.log" 2>&1
echo Starting Neo4j from %NEO4J_DIR% ...
exit /b 0
