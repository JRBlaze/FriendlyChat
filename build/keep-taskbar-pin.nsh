!macro customHeader
  # The assisted installer's directory page is already defined. Enable the
  # built-in shortcut retention even when Setup was opened without --updated.
  !undef /noerrors allowToChangeInstallationDirectory
!macroend
