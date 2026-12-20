@echo off
cd /d "%~dp0\frontend"
REM CINSIDEmini 独立入口：--cinside-mini 参数让主进程默认开启 mini 模式。
REM 已有实例在运行时不会新开进程，而是通过 second-instance 就地切换（无需重启）。
set CINSIDE_MINI=1
call npm run electron:mini
