// Windows Script Host is a GUI executable; do not let the supervisor create a visible console.
var args = WScript.Arguments;
if (args.length !== 1) WScript.Quit(1);
var shell = new ActiveXObject('WScript.Shell');
var command = '"' + args.Item(0) + '" -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File ".\\run.ps1" -StopWithLauncher';
WScript.Quit(shell.Run(command, 0, true));
