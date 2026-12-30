param(
    [switch]$Hidden,
    [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'CodexQuotaResumer\v2'),
    [string]$PreviewPath,
    [switch]$PreviewAuto,
    [switch]$PreviewComposer,
    [switch]$Bundled,
    [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, System.Windows.Forms, System.Drawing
$instance = 'Local\CodexQuotaResumerV2'
if ($SelfTest) {
    $Hidden = $true
    $instance += ".Check.$PID"
    $DataDir = Join-Path ([IO.Path]::GetTempPath()) ('CodexQuotaResumer-check-' + [guid]::NewGuid().ToString('N'))
    $deadline = [datetime]::UtcNow.AddSeconds(65)
}
$DataDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDir)
$snapshot = Join-Path $DataDir 'dashboard.json'
$commands = Join-Path $DataDir 'commands'
$panel = [Windows.Markup.XamlReader]::Parse([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'assets\panel.xaml')))
$ui = @{ Follow=$panel.FindName('Follow'); RetryLog=$panel.FindName('RetryLog') }
foreach ($control in 'Status','Badge','Refresh','Banner','Alert','Primary','Secondary','Auto','Manual','Hint','Jobs','Empty','Scan','ToggleAuto','ModeTitle','ModeHelp','Pending','QueueTitle','Search','Placeholder','Conversations','Recent','QueuedScroll',
    'Feedback','RefreshText','Home','ModeCard','Composer','Capacity','Destination','Rule','ComposerTitle','Fields','FieldsScroll','AddTask','Validation','Discard','Commit') {
    $ui[$control] = $panel.FindName($control)
}

$tabName = if ($PreviewAuto) { 'Auto' } else { 'Manual' }
$labels = @{
    waiting='等待中'; submitting='提交中'; queued='已排入'; running='续跑中'; review='待核对'
    quota='额度中断'; inProgress='执行中'; interrupted='已中断'; failed='执行失败'; completed='已完成'
}
$blue = '#155ABB','#E8F1FF'
$green = '#007665','#D8F6EC'
$amber = '#9D5200','#FFF0D9'
$gray = '#526379','#EAF0F7'

function Format-Moment($Seconds) {
    if (-not $Seconds) { return '尚无记录' }
    $date = [DateTimeOffset]::FromUnixTimeSeconds($Seconds).LocalDateTime
    if ($date.Date -eq [datetime]::Today) { return $date.ToString('HH:mm:ss') }
    return $date.ToString('MM/dd HH:mm')
}

function Get-Usage($Bucket, $Fallback) {
    $label = switch ($Bucket.windowDurationMins) {
        10080 { '每周' }
        1440 { '每日' }
        default {
            if (-not $Bucket.windowDurationMins) { $Fallback }
            elseif ($Bucket.windowDurationMins % 60) { "$($Bucket.windowDurationMins) 分钟" }
            else { "$($Bucket.windowDurationMins / 60) 小时" }
        }
    }
    $percent = if ($null -ne $Bucket.usedPercent) { [Math]::Max(0.0,[Math]::Min(100.0,[double](100 - $Bucket.usedPercent))) }
    $value = if ($null -eq $percent) { '—' } else { "$percent%" }
    $color = if ($null -ne $percent -and $percent -le 10) { '#C35A0A' } else { '#1764D4' }
    $reset = if ($Bucket.resetsAt) { "预计重置  $(Format-Moment $Bucket.resetsAt)" } else { '暂无重置时间' }
    [pscustomobject]@{
        Label="$label · 剩余额度"; Value=$value; Color=$color; Reset=$reset
        Fraction=[Math]::Max(0.0,[Math]::Min(1.0, $percent / 100))
    }
}

function Get-Row($Item, $Queued) {
    $colors = switch ($Item.status) {
        { $_ -in 'review','quota','failed' } { $amber }
        { $_ -in 'waiting','submitting','queued' } { $blue }
        { $_ -in 'inProgress','running' } { $green }
        default { $gray }
    }
    $label = $labels[$Item.status]
    if ($Item.failure) { $label = '待重试'; $colors = $amber }
    if ($Item.switchToken) { $label = '待确认'; $colors = $amber }
    if ($Item.sequenceBlocked) { $label = '已暂停'; $colors = $amber }
    $detail = if ($Queued) {
        $when = if ($Item.dueAt) { Format-Moment $Item.dueAt }
        (@($when,$Item.detail) | Where-Object { $_ }) -join '   ·   '
    } else {
        (@($Item.project,(Format-Moment $Item.updatedAt),$Item.pending) | Where-Object { $_ }) -join '   ·   '
    }
    if ($Item.status -eq 'queued') { $detail = "已进入 Codex 原生队列，请在原会话管理。$detail" }
    if (-not $Queued -and $tabName -eq 'Manual' -and -not $Item.canReserve) {
        $reason = if ($Item.pendingCount -ge 20) { '队列已满' }
                  elseif ($Item.status -in 'failed','interrupted') { '请在原会话处理' }
                  else { '暂不可预约' }
        $detail += "   ·   $reason"
    }
    $title = $Item.title -replace '\s+',' '
    $display = $title
    if ($Queued -and $Item.message) {
        $display = $Item.message -replace '\s+',' '
        $detail = "$title   ·   $detail"
    }
    [pscustomobject]@{
        Id=$Item.id; ThreadId=$Item.threadId; TurnId=$Item.turnId; Title=$display
        Full=$(if ($Queued -and $Item.message) { $Item.message } else { $title })
        Sequence=$(if ($Queued -and $Item.manual -and $Item.sequence) { "$($Item.sequence).  " })
        PendingCount=[int]$Item.pendingCount
        ReserveLabel=$(if ($Item.pendingCount) { '追加任务' } else { '预约任务' })
        Token=$Item.switchToken
        Confirm=$(if ($Queued -and $Item.switchToken -and -not $Item.sequenceBlocked) { 'Visible' } else { 'Collapsed' })
        CanAct=$canAct
        CanCancel=($canWrite -and [bool]$data.owner)
        CanConfirm=($canAct -and $data.quota.allowed -eq $true)
        Label=$label; Color=$colors[0]; Badge=$colors[1]; Tint='Transparent'; Detail=$detail
        Reserve=$(if (-not $Queued -and $tabName -eq 'Manual' -and $Item.canReserve) { 'Visible' } else { 'Collapsed' })
        Cancel=$(if ($Queued -and $Item.status -in 'waiting','review') { 'Visible' } else { 'Collapsed' })
        Dismiss=$(if ($Item.status -eq 'review') { '忽略' } else { '取消' })
    }
}

function Set-Conversations {
    $term = $ui.Search.Text.Trim()
    $ui.Placeholder.Visibility = if ($term) { 'Collapsed' } else { 'Visible' }
    $key = "$term|$tabName|$canAct|$($data.owner)|" + (ConvertTo-Json -InputObject $data.threads -Compress -Depth 4)
    if ($key -ne $script:lastThreads) {
        $rows = foreach ($t in $data.threads) {
            if ($term -and "$($t.title) $($t.project) $($t.threadId)".IndexOf($term,[StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
            Get-Row $t $false
        }
        $ui.Conversations.ItemsSource = @($rows | Where-Object { $_ })
        $script:lastThreads = $key
    }
    $count = $ui.Conversations.Items.Count
    $ui.Recent.Text = "近 24 小时   ·   $count 个会话"
    $ui.Empty.Visibility = if ($count) { 'Collapsed' } else { 'Visible' }
    $ui.Empty.Text = if ($term) { '没有匹配的近期会话' } elseif ($data.lastScanAt) { '近 24 小时没有会话' } else { '正在读取会话…' }
}

function Update-LayoutSize {
    $compact = $panel.ActualHeight -lt 680
    $warning = $ui.Banner.Visibility -eq 'Visible'
    $ui.QueuedScroll.MaxHeight = if ($compact -or $warning) { 62 } else { 124 }
    $ui.ModeCard.Visibility = if ($compact -and $warning -and $tabName -eq 'Manual') { 'Collapsed' } else { 'Visible' }
    $ui.ModeHelp.Visibility = if ($compact -and $warning) { 'Collapsed' } else { 'Visible' }
}
$panel.Add_SizeChanged({ Update-LayoutSize })

function Set-View {
    $script:canWrite = -not $stale -and -not $data.quitting -and -not $pending
    $script:canAct = $canWrite -and $data.online -and [bool]$data.owner
    $warnings = @()
    if ($pending) {
        $delay = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $pending.since
        if ($delay -ge 12 -or $stale) {
            Set-Feedback "已等候 $delay 秒，仍在核对结果，请勿重复提交。" $amber[0]
        }
    }
    if (-not $stale -and -not $data.online -and -not $data.notice) { $warnings += '正在连接 Codex，预约暂不可用。请检查登录状态或点击刷新。' }
    $colors = $green
    if ($fault) { $warnings += $fault }
    if ($data.notice) { $warnings += $data.notice }
    if ($data.logError) { $warnings += $data.logError }
    $held = @($data.jobs | Where-Object switchToken)
    if ($held.Count) { $warnings += "已切换账号，$($held.Count) 项暂停。请在全自动或手动队列逐项确认，或自行在原会话继续。" }
    $failed = @($data.jobs | Where-Object { $_.failure -or $_.status -eq 'review' })
    if ($failed.Count) {
        $job = $failed[0]
        $warnings += "$($failed.Count) 项续跑异常 · $($job.detail)"
        if ($job.failure -and $job.dueAt) { $warnings += "第 $($job.attempt) 次失败，$(Format-Moment $job.dueAt) 复查" }
    }
    if ($stale) { $state = '服务离线'; $colors = $amber }
    elseif (-not $data.online) { $state = '连接中'; $colors = $amber }
    else { $state = '已连接' }
    $ui.Status.Text = $state
    $ui.Status.Foreground = $colors[0]
    $ui.Badge.Background = $colors[1]
    $ui.Refresh.IsEnabled = $canWrite
    $ui.RefreshText.Text = if ($pending.action -eq 'refresh') { '扫描中' } else { '刷新' }
    $ui.Follow.IsChecked = [bool]$data.follow
    $ui.Follow.IsEnabled = $canAct -and $null -ne $data.follow
    $ui.Alert.Text = $ui.Alert.ToolTip = $warnings -join '  ·  '
    $ui.Banner.Visibility = if ($warnings.Count) { 'Visible' } else { 'Collapsed' }
    $ui.Primary.Content = Get-Usage $data.quota.primary '主窗口'
    $ui.Secondary.Content = Get-Usage $data.quota.secondary '次窗口'
    $ui.Hint.Text = if ($stale) { '显示上次记录' }
        elseif ($data.quota.allowed -eq $true) { '额度可用' }
        elseif ($data.quota.allowed -eq $false) { '等待额度恢复' }
        else { '等待额度确认' }
    $ui.Scan.Text = if ($data.lastScanAt) { "上次检查   $(Format-Moment $data.lastScanAt)" } else { '等待首次扫描' }
    $manual = $tabName -eq 'Manual'
    $jobs = @($data.jobs | Where-Object { $_ -and [bool]$_.manual -eq $manual })
    $ui.Manual.Content = "手动预约  $(@($data.jobs | Where-Object manual).Count)"
    $ui.Auto.Content = "自动队列  $(@($data.jobs | Where-Object { $_ -and -not $_.manual }).Count)"
    foreach ($tab in 'Auto','Manual') {
        $selected = $tab -eq $tabName
        $ui[$tab].Background = if ($selected) { '#185ED6' } else { 'Transparent' }
        $ui[$tab].BorderBrush = 'Transparent'
        $ui[$tab].Foreground = if ($selected) { 'White' } else { $gray[0] }
    }
    $ui.ToggleAuto.IsEnabled = $canAct
    $ui.ToggleAuto.Content = if ($data.automatic) { '关闭全自动' } else { '开启全自动' }
    $ui.ToggleAuto.ToolTip = if ($data.automatic) { '全自动已开启。关闭会取消等待中的自动续跑。' } else { '全自动已关闭。开启后会监控因额度耗尽而中断的任务。' }
    if ($manual) {
        $ui.ModeTitle.Text = '选择会话，安排下一步'
        $ui.ModeHelp.Text = '下次额度刷新并确认可用后发送首条任务。同一会话内，上一条完成后才发送下一条。'
        $ui.QueueTitle.Text = "手动队列   ·   $($jobs.Count)"
    } else {
        $ui.ModeTitle.Text = if ($data.automatic) { '正在监控运行中的任务' } else { '全自动已关闭' }
        $ui.ModeHelp.Text = '开启后，任务因额度耗尽中断时会自动等待恢复并续跑。不会补发旧任务。'
        $ui.QueueTitle.Text = "自动续跑   ·   $($jobs.Count)"
    }
    $ui.Pending.Visibility = if ($jobs.Count) { 'Visible' } else { 'Collapsed' }
    Update-LayoutSize
    $key = "$tabName|$canAct|$canWrite|$($data.owner)|$($data.quota.allowed)|" + (ConvertTo-Json -InputObject $jobs -Compress -Depth 4)
    if ($key -ne $script:lastList) {
        $ui.Jobs.ItemsSource = @($jobs | ForEach-Object { Get-Row $_ $true })
        $script:lastList = $key
    }
    Set-Conversations
    if ($draft) { Update-Composer }
}

function Update-Composer {
    $count = $ui.Fields.Children.Count
    $total = $draft.existing + $count
    $ui.Capacity.Text = "该会话  $total / 20 条"
    $ui.AddTask.IsEnabled = $total -lt 20 -and -not $pending
    $ui.Discard.IsEnabled = -not $pending
    $ui.Commit.Content = "加入队列  ·  $count 条"
    $problem = ''
    for ($i = 0; $i -lt $count; $i++) {
        $field = $ui.Fields.Children[$i]
        $header = $field.Children[0].Children
        $text = $field.Children[1].Child
        $number = $draft.offset + $i + 1
        $header[0].IsEnabled = $count -gt 1 -and -not $pending
        $text.IsReadOnly = [bool]$pending
        $header[1].Text = "任务 $number"
        [Windows.Automation.AutomationProperties]::SetName($text,"任务 $number")
        $length = $text.Text.Trim().Length
        $header[2].Text = "$length / 16000"
        $header[2].Foreground = if ($length -gt 16000) { '#A33D2A' } else { '#566C87' }
        if (-not $problem) {
            if (-not $length) { $problem = "请填写任务 $number" }
            elseif ($length -gt 16000) { $problem = "任务 $number 超出 16000 字" }
        }
    }
    $live = $data.threads | Where-Object { $_.threadId -eq $draft.target.threadId } | Select-Object -First 1
    if ($stale -or -not $data.online) { $problem = '暂时离线，恢复连接后可再次检查。' }
    elseif ($data.owner -ne $draft.target.owner) { $problem = '账号已切换，请切回原账号。' }
    elseif (-not $live.canReserve -or $live.turnId -ne $draft.target.turnId -or [int]$live.pendingCount -ne $draft.existing) {
        $problem = '会话或队列已变化，请保存内容并重新选择会话。'
    }
    if ($pending) {
        $ui.Validation.Text = $ui.Feedback.Text
        $ui.Validation.Foreground = $ui.Feedback.Foreground
        $ui.Commit.Content = '等待确认…'
    } else {
        $ui.Validation.Text = if ($problem) { $problem } elseif ($draft.error) { $draft.error } else { '回车换行，每个输入框是一条任务' }
        $ui.Validation.Foreground = if ($problem -or $draft.error) { '#A33D2A' } else { '#566C87' }
    }
    $ui.Validation.ToolTip = $ui.Validation.Text
    $ui.Commit.IsEnabled = -not $problem -and $canAct
}

function Add-TaskField([string]$Value) {
    if ($ui.Fields.Children.Count + $draft.existing -ge 20) { return }
    $field = $panel.Resources['Editor'].LoadContent()
    $box = $field.Children[1].Child
    $box.Text = $Value
    $box.Add_TextChanged({ $draft.error = ''; Update-Composer })
    $remove = $field.Children[0].Children[0]
    $remove.Tag = $field
    $remove.Add_Click({ param($sender,$evt)
        $ui.Fields.Children.Remove($sender.Tag)
        Update-Composer
        [void]$ui.AddTask.Focus()
    })
    [void]$ui.Fields.Children.Add($field)
    Update-Composer
    $ui.FieldsScroll.ScrollToEnd()
    [void]$box.Focus()
    $box.SelectAll()
}

function Show-Composer($Row, $Target) {
    $offset = $Row.PendingCount
    if ($offset -and $Row.ThreadId) {
        foreach ($job in $data.jobs) {
            if ($job.threadId -eq $Row.ThreadId -and $job.manual -and $job.sequence -gt $offset) { $offset = $job.sequence }
        }
    }
    $script:draft = @{ offset=$offset; existing=$Row.PendingCount; target=$Target; focus=[Windows.Input.Keyboard]::FocusedElement }
    $ui.Home.IsEnabled = $false
    $ui.Composer.Visibility = 'Visible'
    $ui.Destination.Text = $ui.Destination.ToolTip = $Row.Title
    $ui.ComposerTitle.Text = if ($draft.existing) { '追加任务' } else { '预约任务' }
    $ui.Rule.Text = if ($draft.existing) {
        "已有 $($draft.existing) 条任务。新任务排在队尾，上一条成功后才会继续。"
    } else { '下次额度刷新并可用后发送第一条。上一条成功后，再按顺序发送下一条。' }
    Add-TaskField '继续'
}

function Close-Composer {
    $ui.Composer.Visibility = 'Collapsed'
    $ui.Home.IsEnabled = $true
    $ui.Fields.Children.Clear()
    if ($draft.focus) { [void]$draft.focus.Focus() }
    $script:draft = $null
}

$ui.AddTask.Add_Click({ Add-TaskField '' })
$ui.Discard.Add_Click({ Close-Composer })
$ui.Composer.Add_PreviewKeyDown({ param($sender,$evt)
    if (-not $pending -and $evt.Key -eq 'Escape') { $evt.Handled = $true; Close-Composer }
})
$ui.Commit.Add_Click({
    Update-Composer
    if (-not $ui.Commit.IsEnabled) { return }
    $draft.target.messages = @(foreach ($field in $ui.Fields.Children) { $field.Children[1].Child.Text.Trim() })
    [void](Write-Command 'reserve' $draft.target)
})

function Set-Feedback($Message, $Color) {
    $ui.Feedback.Text = $ui.Feedback.ToolTip = $Message
    $ui.Feedback.Foreground = $Color
}

function Receive-Result {
    if (-not $pending -or -not $data.commandResults) { return }
    $result = $data.commandResults.($pending.requestId)
    if ($null -eq $result -or $result.ok -isnot [bool]) { return }
    $action = $pending.action
    $script:pending = $null
    if ($result.ok) {
        Set-Feedback $result.message $green[0]
        if ($action -eq 'reserve') {
            Close-Composer
            $ui.QueuedScroll.ScrollToEnd()
        }
    } else {
        Set-Feedback $result.message $amber[0]
        if ($action -eq 'reserve') { $draft.error = $result.message }
    }
}

if ($PreviewPath) {
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $data = @{
        online=$true; lastScanAt=$now; owner='demo'; automatic=[bool]$PreviewAuto; follow=[bool]$PreviewAuto
        threads=@(
            @{ threadId='demo'; turnId='demo'; title='修复行情数据接口'; project='TradingAgents'; status='inProgress'; canReserve=$true; updatedAt=$now }
            @{ title='完善看板筛选与导出'; project='Dashboard'; status='completed'; pending='已预约 2 条'; canReserve=$true; pendingCount=2; updatedAt=$now-900 }
            @{ title='整理发布说明'; project='Codex'; status='completed'; canReserve=$true; updatedAt=$now-1800 }
            @{ title='核对数据同步日志'; project='Sync'; status='quota'; canReserve=$true; updatedAt=$now-3600 }
        )
        quota=@{
            allowed=$true; checkedAt=$now
            primary=@{ usedPercent=46; windowDurationMins=300; resetsAt=$now+3600 }
            secondary=@{ usedPercent=23; windowDurationMins=10080; resetsAt=$now+260000 }
        }
        jobs=@(
            @{ title='完善看板筛选与导出'; manual=$true; status='waiting'; sequence=1; message='完善日期和地区筛选，保留上次选择'; detail='等待额度刷新'; dueAt=$now+3600 }
            @{ title='核对数据同步日志'; manual=$false; status='waiting'; detail='已识别额度中断，正在复查' }
        )
    }
    if ($PreviewAuto) {
        $data.jobs = @($data.jobs[1])
        $data.jobs[0].detail = '等待额度恢复'
        $data.quota.allowed = $false
        $data.quota.primary.usedPercent = 100
    } else { $data.jobs = @($data.jobs[0]) }
    if (-not $PreviewAuto) {
        $data.jobs += @{ title='完善看板筛选与导出'; manual=$true; status='waiting'; sequence=2; message='检查导出的 CSV 文件并补充回归测试'; detail='等待上一条完成' }
    }
    Set-View
    if ($PreviewComposer) {
        Show-Composer $ui.Conversations.Items[0] @{ owner=$data.owner; threadId='demo'; turnId='demo' }
        $ui.Fields.Children[0].Children[1].Child.Text = "检查接口超时的原因。`r`n保留现有的重试策略。"
        Add-TaskField '运行回归测试，整理修改摘要。'
    }
    $size = [Windows.Size]::new(840,770)
    $panel.Measure($size)
    $panel.Arrange([Windows.Rect]::new($size))
    $panel.UpdateLayout()
    $bitmap = [Windows.Media.Imaging.RenderTargetBitmap]::new($size.Width,$size.Height,96,96,[Windows.Media.PixelFormats]::Pbgra32)
    $bitmap.Render($panel)
    $encoder = [Windows.Media.Imaging.PngBitmapEncoder]::new()
    $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
    $file = [IO.File]::Create($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($PreviewPath))
    try { $encoder.Save($file) } finally { $file.Dispose() }
    return
}

function Read-Dashboard {
    if (-not [IO.File]::Exists($snapshot)) { return $null }
    # Let Node replace the file while the tray holds the read handle.
    $stream = [IO.File]::Open($snapshot,'Open','Read',[IO.FileShare]'ReadWrite, Delete')
    try {
        $reader = [IO.StreamReader]::new($stream)
        return ($reader.ReadToEnd() | ConvertFrom-Json)
    } finally { $stream.Dispose() }
}

function Write-Command($Action, $Id) {
    try {
        if ($Action -ne 'quit' -and $pending) { return $false }
        $command = @{ action=$Action; requestId=[guid]::NewGuid().ToString() }
        if ($Id) { $command.id = $Id }
        $path = Join-Path $commands ("$([datetime]::UtcNow.Ticks)-$([guid]::NewGuid())")
        [IO.File]::WriteAllText("$path.tmp",($command | ConvertTo-Json -Compress -Depth 5))
        [IO.File]::Move("$path.tmp","$path.json")
    } catch {
        [void][Windows.MessageBox]::Show("命令写入失败。$($_.Exception.Message)",$window.Title)
        return $false
    }
    if ($Action -ne 'quit') {
        $script:pending = @{ action=$Action; requestId=$command.requestId; since=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds() }
        $progress = switch ($Action) {
            'refresh' { '正在扫描会话并检查额度…' }
            'reserve' { '等待后台确认入队，请勿重复提交…' }
            'cancel' { '正在取消任务…' }
            'confirmSwitch' { '正在核对账号和任务…' }
            default { '正在更新设置…' }
        }
        Set-Feedback $progress $blue[0]
        Set-View
    }
    return $true
}

function Show-Panel {
    $window.Show()
    $window.WindowState = 'Normal'
    [void]$window.Activate()
}

function Send-Notice($Message, $Icon = 'Info') {
    if (-not $SelfTest) { $tray.ShowBalloonTip(6000,$window.Title,$Message,[Windows.Forms.ToolTipIcon]$Icon) }
}

function Open-RetryLog {
    $path = Join-Path $DataDir 'retry.log'
    if ([IO.File]::Exists($path)) {
        Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\notepad.exe') -ArgumentList ('"{0}"' -f $path) -WindowStyle Normal
    } else {
        [void][Windows.MessageBox]::Show($window,'暂无续跑记录。首次排队或出现错误后将自动生成日志。',$window.Title)
    }
}

function Sync-Dashboard {
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $script:fault = ''
    try {
        try { $script:data = Read-Dashboard } catch {
            $script:data = $null
            $script:fault = '状态文件暂时无法读取，正在重新连接。'
        }
        $process = if ($worker -and -not $worker.HasExited) { $worker }
        if (-not $process -and $data.pid) {
            # A previous PID may now belong to an unrelated Node application.
            $candidate = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$data.pid)" -ErrorAction SilentlyContinue
            if ($candidate.Name -eq 'node.exe' -and $candidate.CommandLine -match 'codex-quota-resumer\.mjs' -and
                $candidate.CommandLine.IndexOf($DataDir,[StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $script:worker = Get-Process -Id $data.pid -ErrorAction SilentlyContinue
                $process = $worker
            }
        }
        if (-not $process -and $now -ge $script:restartAt) {
            $script:restartAt = $now + 30
            $node = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin\node.exe'
            if ($Bundled) { $node = Join-Path $PSScriptRoot 'runtime\node.exe' }
            elseif (-not [IO.File]::Exists($node)) { $node = (Get-Command node.exe -ErrorAction Stop).Source }
            $entry = Join-Path $PSScriptRoot 'codex-quota-resumer.mjs'
            $argsList = '"{0}" --data-dir "{1}"' -f $entry,$DataDir.TrimEnd('\')
            $script:worker = Start-Process -FilePath $node -ArgumentList $argsList -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
            $process = $worker
        }
        $script:stale = -not $process -or $data.pid -ne $process.Id -or $now - $data.updatedAt -gt 20
        if (-not $process) { $script:fault = '后台服务已退出，稍后自动重试。请检查 Node.js 和 Codex CLI。' }
        elseif (-not $data.updatedAt) { $script:fault = '等待后台服务启动…' }
        elseif ($stale) { $script:fault = '服务心跳已过期，当前显示上次记录。' }
        elseif ($data.scanStartedAt -and $now - $data.scanStartedAt -gt 180) {
            $script:fault = '本轮扫描已超过 3 分钟。当前会话和额度信息可能过期。'
        }
        elseif ($data.online -and $data.lastScanAt -and $now - $data.lastScanAt -gt 180) {
            $script:fault = '超过 3 分钟未完成扫描，续跑可能延迟。请查看重试日志。'
        }
    } catch {
        $script:stale = $true
        $script:fault = "服务连接失败。$($_.Exception.Message)"
    }

    if ($fault) {
        if (-not $script:faultSince) { $script:faultSince = $now }
        if ($now - $script:faultSince -ge 20 -and -not $script:faultNotified) {
            Send-Notice $fault 'Warning'
            $script:faultNotified = $true
        }
    } else { $script:faultSince = 0; $script:faultNotified = $false }
    if ($data -and -not $stale) {
        $next = @{}
        foreach ($job in $data.jobs) {
            $next[$job.id] = if ($job.switchToken) { $job.switchToken } elseif ($job.failure) { $job.failure } else { $job.status }
            if ($previous -and $previous[$job.id] -eq $next[$job.id]) { continue }
            if ($job.switchToken) {
                Send-Notice '有续跑任务需要确认账号。点击打开面板，查看原因并逐项确认。' 'Warning'
            } elseif ($job.failure) {
                Send-Notice "续跑失败 · $($job.failure)。$(Format-Moment $job.dueAt) 复查，点击查看日志入口。" 'Warning'
            } elseif ($job.status -eq 'review') {
                Send-Notice "续跑待核对 · $($job.detail)" 'Warning'
            } elseif ($previous -and $job.status -in 'queued','running') {
                Send-Notice "任务$($labels[$job.status])。点击查看续跑面板。"
            }
        }
        if ($data.notice -and -not $script:offlineNotified -and -not $data.quitting) {
            Send-Notice $data.notice 'Warning'
            $script:offlineNotified = $true
        } elseif (-not $data.notice) { $script:offlineNotified = $false }
        $script:previous = $next
    }
    Receive-Result
    Set-View
    $tray.Text = "$($window.Title) · $($ui.Status.Text)"
}

# A second launch brings the existing panel to the front.
$showSignal = [Threading.EventWaitHandle]::new($false,'AutoReset',"$instance.Show")
$created = $false
$mutex = [Threading.Mutex]::new($true,"$instance.Panel",[ref]$created)
if (-not $created) {
    if (-not $Hidden) { [void]$showSignal.Set() }
    $showSignal.Dispose()
    $mutex.Dispose()
    return
}

try {
    [void][IO.Directory]::CreateDirectory($commands)
    $window = [Windows.Window]::new()
    $window.Title = 'Codex 续跑助手 2.1.3'
    $window.Content = $panel
    $window.Width = 856
    $window.Height = [Math]::Min(818,[Windows.SystemParameters]::WorkArea.Height)
    $window.MinWidth = 700
    $window.MinHeight = 610
    $window.WindowStartupLocation = 'CenterScreen'
    $window.Add_Closing({ param($sender,$eventArgs)
        $eventArgs.Cancel = $true
        $sender.Hide()
    })
    $tray = [Windows.Forms.NotifyIcon]::new()
    $iconFile = Join-Path $PSScriptRoot 'assets\icons\tray-v2-loop-arrows.png'
    $iconBitmap = [Drawing.Bitmap]::new($iconFile)
    $tray.Icon = [Drawing.Icon]::FromHandle($iconBitmap.GetHicon())
    $window.Icon = [Windows.Media.Imaging.BitmapImage]::new([uri]$iconFile)
    $tray.Add_MouseClick({ param($sender,$ev)
        if ($ev.Button -eq 'Left') { Show-Panel }
    })
    $tray.Add_BalloonTipClicked({ Show-Panel })
    $menu = [Windows.Forms.ContextMenuStrip]::new()
    $menu.Items.Add('打开续跑面板').Add_Click({ Show-Panel })
    $ui.RetryLog.Add_Click({ Open-RetryLog })
    $menu.Items.Add('退出自动续跑').Add_Click({
        if ((-not $data.pid -and -not $worker) -or (Write-Command 'quit' @{ instanceId=$data.instanceId })) {
            $timer.Stop()
            [Windows.Threading.Dispatcher]::CurrentDispatcher.InvokeShutdown()
        }
    })
    $tray.ContextMenuStrip = $menu
    $tray.Visible = -not $SelfTest
    $ui.Follow.Add_Click({
        $owner = $data.owner
        $enable = $ui.Follow.IsChecked
        $ui.Follow.IsChecked = [bool]$data.follow
        if ($enable) {
            $answer = [Windows.MessageBox]::Show($window,'新账号有额度时，旧任务需逐项确认。新账号也已耗尽时，会在额度恢复后自动继续。原会话内容可能发送到新账号或工作区，并消耗其额度。确定开启吗？',$window.Title,'YesNo','Warning','No')
            if ($answer -ne 'Yes') { return }
        }
        $action = if ($enable) { 'followOn' } else { 'followOff' }
        if (Write-Command $action @{owner=$owner}) { $ui.Follow.IsEnabled = $false }
    })
    foreach ($name in 'Auto','Manual') {
        $ui[$name].Add_Click({ param($sender,$ev) $script:tabName = $sender.Name; Set-View })
    }
    $ui.Search.Add_TextChanged({ Set-Conversations })
    $ui.ToggleAuto.Add_Click({
        $owner = $data.owner
        $action = if ($data.automatic) { 'autoOff' } else { 'autoOn' }
        if ($data.automatic -and ($data.jobs | Where-Object { -not $_.manual -and $_.status -eq 'waiting' })) {
            if ([Windows.MessageBox]::Show($window,'关闭后会取消等待中的自动续跑。确定关闭吗？',$window.Title,'YesNo','Warning','No') -ne 'Yes') { return }
        }
        [void](Write-Command $action @{owner=$owner})
    })
    $ui.Refresh.Add_Click({ if (Write-Command 'refresh') { $ui.Refresh.IsEnabled = $false } })
    $rowClick = [Windows.RoutedEventHandler]{
        param($sender,$evt)
        $button = $evt.OriginalSource
        $row = $button.DataContext
        if ($button.Tag -eq 'open') {
            try {
                $thread = [guid]::Parse($row.ThreadId)
                Start-Process -FilePath "codex://threads/$thread"
            } catch {
                [void][Windows.MessageBox]::Show("无法打开 Codex，请在客户端中查看该会话。$($_.Exception.Message)",$window.Title)
            }
            return
        }
        if (-not $canWrite -or -not $button.IsEnabled) { return }
        $target = @{owner=$data.owner; threadId=$row.ThreadId; turnId=$row.TurnId; id=$row.Id; token=$row.Token}
        if ($button.Tag -eq 'reserve') {
            Show-Composer $row $target
            return
        }
        if ($button.Tag -eq 'cancel') {
            $title = $row.Title.Substring(0,[Math]::Min(90,$row.Title.Length))
            $question = "确定$($row.Dismiss)「$title」？已交给 Codex 的任务需在原会话处理。"
            if ([Windows.MessageBox]::Show($window,$question,$window.Title,'YesNo','Warning','No') -ne 'Yes') { return }
        }
        [void](Write-Command $button.Tag $target)
    }
    $ui.Jobs.AddHandler([Windows.Controls.Primitives.ButtonBase]::ClickEvent, $rowClick)
    $ui.Conversations.AddHandler([Windows.Controls.Primitives.ButtonBase]::ClickEvent, $rowClick)
    $timer = [Windows.Threading.DispatcherTimer]::new()
    $timer.Interval = [TimeSpan]::FromSeconds(2)
    $timer.Add_Tick({
        if ($showSignal.WaitOne(0)) { Show-Panel }
        Sync-Dashboard
        if ($SelfTest -and ($data.online -or [datetime]::UtcNow -ge $deadline)) {
            $size = [Windows.Size]::new(800,720)
            $panel.Measure($size)
            $panel.Arrange([Windows.Rect]::new($size))
            foreach ($tab in 'Auto','Manual') {
                $ui[$tab].RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
                $panel.UpdateLayout()
            }
            $script:passed = $data.online -and -not $stale -and -not $data.automatic -and -not $data.jobs.Count -and $ui.Follow.IsEnabled -and $ui.Conversations.Items.Count -eq $data.threadCount
            $menu.Items[1].PerformClick()
        }
    })
    Sync-Dashboard
    if (-not $Hidden) { Show-Panel }
    $timer.Start()
    [Windows.Threading.Dispatcher]::Run()
    if ($SelfTest) {
        if (-not $worker.WaitForExit(15000) -or -not $passed) { throw 'Self-test failed' }
    }
} finally {
    if ($timer) { $timer.Stop() }
    if ($tray) { $tray.Dispose() }
    if ($menu) { $menu.Dispose() }
    if ($iconBitmap) { $iconBitmap.Dispose() }
    $mutex.ReleaseMutex()
    $mutex.Dispose()
    if ($SelfTest -and $worker -and $worker.HasExited) {
        foreach ($file in 'dashboard.json','queue.sqlite','queue.sqlite-journal','retry.log') { [IO.File]::Delete((Join-Path $DataDir $file)) }
        [IO.Directory]::Delete($commands)
        [IO.Directory]::Delete($DataDir)
    }
    $showSignal.Dispose()
}
