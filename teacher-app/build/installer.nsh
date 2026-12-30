; Runs at the end of the Windows install (installer is already elevated).
; The Teacher app needs TCP 3001 for the classroom server and UDP 3009 so
; ProDesk Student can find this PC automatically on the local network.
!macro customInstall
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="ProDesk Teacher Server"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="ProDesk Teacher Discovery"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="ProDesk Teacher Server" dir=in action=allow protocol=TCP localport=3001 profile=private,domain'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="ProDesk Teacher Discovery" dir=in action=allow protocol=UDP localport=3009 profile=private,domain'
!macroend
