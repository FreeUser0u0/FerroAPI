; FerroAPI NSIS uninstall hooks.
;
; Tauri inserts this macro into the uninstall section of the generated
; installer.nsi. Update mode keeps user state, so clean the registry only on a
; real uninstall.

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    ; Per-user settings written by the app.
    DeleteRegKey HKCU "Software\FerroAPI\FerroAPI"
    ; Drop the vendor key only when no other FerroAPI products remain.
    DeleteRegKey /ifempty HKCU "Software\FerroAPI"
  ${EndIf}
!macroend
