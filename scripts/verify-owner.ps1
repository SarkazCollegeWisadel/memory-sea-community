param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime,System.Windows.Forms,System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("39e050c3-4e74-441a-8dc0-b81104df949c"), InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
interface IConsentWindow {
    [return: MarshalAs(UnmanagedType.IInspectable)]
    object RequestVerificationForWindowAsync(IntPtr owner, [MarshalAs(UnmanagedType.HString)] string message, ref Guid iid);
}
public static class Consent {
    public static bool Check(object factory) { return factory is IConsentWindow; }
    public static object Request(object factory, IntPtr owner, string prompt, Guid iid) {
        return ((IConsentWindow)factory).RequestVerificationForWindowAsync(owner, prompt, ref iid);
    }
}
'@
$verifier = [Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]
$factory = [Runtime.InteropServices.WindowsRuntime.WindowsRuntimeMarshal]::GetActivationFactory($verifier)
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetGenericArguments().Count -eq 1
} | Select-Object -First 1
function Read-ConsentResult($op, $type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null,@($op))
    while (!$task.IsCompleted) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 60 }
    return $task.GetAwaiter().GetResult()
}
$available = Read-ConsentResult ($verifier::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability,Windows.Security.Credentials.UI,ContentType=WindowsRuntime])
if ($available.ToString() -ne 'Available' -or ![Consent]::Check($factory)) { exit 3 }
$operationType = $verifier.GetMethod('RequestVerificationAsync').ReturnType
if ($CheckOnly) { Write-Output 'Windows Hello available'; exit 0 }
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($data.digest -notmatch '^[0-9a-f]{64}$') { exit 4 }
$short = $data.digest.Substring(0,12)
$action = if ($data.id) { "更正 #$($data.id)" } else { '新增记忆' }
[Windows.Forms.Application]::EnableVisualStyles()
$form = [Windows.Forms.Form]::new()
$form.Text = "记忆海    /    $action    /    $short"
$form.StartPosition = 'CenterScreen'
$form.ClientSize = [Drawing.Size]::new(840,515)
$form.MinimumSize = [Drawing.Size]::new(640,365)
$form.Font = [Drawing.Font]::new('Microsoft YaHei UI',10)
$form.BackColor = [Drawing.Color]::FloralWhite
$layout = [Windows.Forms.TableLayoutPanel]::new()
$layout.Dock = 'Fill'
$layout.Padding = [Windows.Forms.Padding]::new(16)
$layout.ColumnCount = 2
$layout.RowCount = 3
foreach ($size in @(50,50)) { [void]$layout.ColumnStyles.Add([Windows.Forms.ColumnStyle]::new('Percent',$size)) }
foreach ($size in @(9,77,14)) { [void]$layout.RowStyles.Add([Windows.Forms.RowStyle]::new('Percent',$size)) }
$form.Controls.Add($layout)
for ($i = 0; $i -lt 2; $i++) {
    $label = [Windows.Forms.Label]::new()
    $label.Text = @("当前原文    /    $($data.source)", "拟写入    /    $($data.origin)")[$i]
    $label.Dock = 'Fill'
    $layout.Controls.Add($label,$i,0)
    $field = [Windows.Forms.RichTextBox]::new()
    $field.ReadOnly = $true
    $field.DetectUrls = $false
    $field.BackColor = [Drawing.Color]::White
    $field.Dock = 'Fill'
    $field.Text = @([string]$data.before, [string]$data.after)[$i]
    $layout.Controls.Add($field,$i,1)
}
$cancel = [Windows.Forms.Button]::new()
$cancel.Text = '取消'
$cancel.DialogResult = 'Cancel'
$cancel.Dock = 'Fill'
$form.CancelButton = $cancel
$layout.Controls.Add($cancel,0,2)
$sign = [Windows.Forms.Button]::new()
$sign.Text = '仅批准这一笔    /    Windows Hello'
$sign.Dock = 'Fill'
$layout.Controls.Add($sign,1,2)
$state = @{ verified = $false }
$sign.Add_Click({
    $sign.Enabled = $false
    try {
        $op = [Consent]::Request($factory, $form.Handle, "记忆海 · $action · $short", $operationType.GUID)
        $answer = Read-ConsentResult $op ($operationType.GetGenericArguments()[0])
        if (!$form.IsDisposed -and $form.Visible -and $answer.ToString() -eq 'Verified') {
            $state.verified = $true
            $form.DialogResult = 'OK'
        }
    } finally { $form.Close() }
})
try { if ($form.ShowDialog() -eq 'OK' -and $state.verified) { Write-Output $data.digest } }
finally { $form.Dispose() }
