param(
    [switch]$Hidden,
    [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'CodexQuotaResumer\v2'),
    [string]$PreviewPath
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, System.Windows.Forms, System.Drawing
$DataDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDir)
$snapshot = Join-Path $DataDir 'dashboard.json'
$commands = Join-Path $DataDir 'commands'
$panel = [Windows.Markup.XamlReader]::Parse([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'assets\panel.xaml')))
$ui = @{}
foreach ($control in 'Status','Badge','Pause','Refresh','Banner','Alert','Primary','Secondary','Queue','History','Hint','Jobs','Empty','EmptyTitle','EmptyTip','Scan','Threads','PickBar','Only','All','Picked','Search','Placeholder','PickTip','Conversations','JobPane') {
    $ui[$control] = $panel.FindName($control)
}

$tabName = 'Threads'
$terminal = 'completed','superseded','cancelled'
$labels = @{
    waiting='等待中'; checking='检查中'; submitting='提交中'; running='续跑中'
    review='待核对'; completed='已完成'; cancelled='已取消'; superseded='已接手'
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
    $percent = $Bucket.usedPercent
    $value = if ($null -eq $percent) { '—' } else { "$percent%" }
    $color = if ($percent -ge 95) { '#C35A0A' } else { '#1764D4' }
    $reset = if ($Bucket.resetsAt) { "预计重置  $(Format-Moment $Bucket.resetsAt)" } else { '暂无重置时间' }
    [pscustomobject]@{
        Label="$label · 已用额度"; Value=$value; Color=$color; Reset=$reset
        Fraction=[Math]::Max(0.0,[Math]::Min(1.0, $percent / 100))
    }
}

function Get-Row($Job) {
    $colors = switch ($Job.status) {
        'review' { $amber }
        'waiting' { $blue }
        { $_ -in 'completed','running' } { $green }
        default { $gray }
    }
    $detail = @()
    if ($Job.status -in $terminal) { $detail += Format-Moment $Job.updatedAt }
    if ($Job.status -eq 'waiting' -and $Job.dueAt) { $detail += "$(Format-Moment $Job.dueAt) 再检查" }
    if ($Job.detail) { $detail += $Job.detail -replace '\s+',' ' }
    $held = $Job.enabled -eq $false -and ($Job.status -eq 'waiting' -or $Job.canQueue)
    if ($held) { $detail = @('未勾选，不会发送。可在「选择会话」中勾选。') }
    [pscustomobject]@{
        Id=$Job.id; ThreadId=$Job.threadId; Title=($Job.title -replace '\s+',' '); Label=$labels[$Job.status]
        Color=$colors[0]; Tint=$colors[1]; Detail=($detail -join '  ·  ')
        CanRefresh=$(if ($Job.status -eq 'waiting') { 'Visible' } else { 'Collapsed' })
        CanQueue=$(if (-not $held -and $Job.status -eq 'review' -and $Job.canQueue -eq $true) { 'Visible' } else { 'Collapsed' })
        CanDismiss=$(if ($Job.status -in 'waiting','review') { 'Visible' } else { 'Collapsed' })
        Dismiss=$(if ($Job.status -eq 'review') { '忽略' } else { '取消' })
    }
}

function Set-Conversations {
    $term = $ui.Search.Text.Trim()
    $ui.Placeholder.Visibility = if ($term) { 'Collapsed' } else { 'Visible' }
    $ui.All.IsChecked = [bool]$data.all
    $ui.Only.IsChecked = -not $data.all
    $ui.All.IsEnabled = $ui.Only.IsEnabled = -not $stale -and [bool]$data.owner
    $count = @($data.threads | Where-Object selected).Count
    $ui.PickTip.Text = if ($data.all) { '所有会话因额度中断时都会自动排队。切回「仅续跑勾选的会话」可单独选择。' }
        elseif ($count) { "已选 $count 个。额度中断后自动续跑。普通会话可点「预约一次」，下次额度恢复后发送「继续」。" }
        else { '勾选需要续跑的会话，选择自动保存。未勾选的会话不会发送任何消息。' }
    $key = "$term|$($ui.Picked.IsChecked)|$($data.all)|$stale|" + (ConvertTo-Json -InputObject $data.threads -Compress -Depth 4)
    if ($key -ne $script:lastThreads) {
        $rows = foreach ($t in $data.threads) {
            if ($ui.Picked.IsChecked -and -not $t.selected) { continue }
            if ($term -and "$($t.title) $($t.project) $($t.threadId)".IndexOf($term,[StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
            $label = switch ($t.status) {
                'quota' { '额度中断' }
                'inProgress' { '执行中' }
                'interrupted' { '已中断' }
                'failed' { '执行失败' }
                'completed' { '最近一轮已完成' }
                default { if ($t.status -and $labels[$t.status]) { $labels[$t.status] } else { '暂无状态' } }
            }
            if ($t.reserved) { $label = '已预约一次' }
            if (-not $t.selected -and $t.status -in 'review','waiting' -and -not $t.reserved) { $label = '额度中断' }
            [pscustomobject]@{
                ThreadId=$t.threadId; TurnId=$t.turnId; Title=($t.title -replace '\s+',' ')
                Selected=[bool]$t.selected; CanPick=(-not $data.all -and -not $stale)
                Detail=(@($t.project,$label,(Format-Moment $t.updatedAt)) | Where-Object { $_ }) -join '   ·   '
                Tint=$(if ($t.selected -and -not $data.all) { '#EFF6FF' } else { '#FFFFFF' })
                CanReserve=$(if ($t.canReserve) { 'Visible' } else { 'Collapsed' })
            }
        }
        $ui.Conversations.ItemsSource = @($rows | Where-Object { $_ })
        $script:lastThreads = $key
    }
    $ui.Empty.Visibility = if ($ui.Conversations.Items.Count) { 'Collapsed' } else { 'Visible' }
    $ui.EmptyTitle.Text = if ($data.lastScanAt) { '没有匹配的会话' } else { '正在读取会话' }
    $ui.EmptyTip.Text = if ($ui.Picked.IsChecked) { '取消「只看已选」可浏览全部会话' } else { '可按会话名称或项目名称查找' }
}

function Set-View {
    $warnings = @()
    $colors = $green
    if ($fault) { $warnings += $fault }
    if ($data.notice) { $warnings += $data.notice }
    if ($stale) { $state = '服务离线'; $colors = $amber }
    elseif (-not $data.online) { $state = '连接中'; $colors = $amber }
    elseif ($data.paused) { $state = '已暂停'; $colors = $gray }
    else { $state = '监控中' }

    $ui.Status.Text = $state
    $ui.Status.Foreground = $colors[0]
    $ui.Badge.Background = $colors[1]
    $ui.Pause.Content = if ($data.paused) { '恢复续跑' } else { '暂停续跑' }
    $ui.Pause.IsEnabled = $ui.Refresh.IsEnabled = -not $stale
    $ui.Alert.Text = $ui.Alert.ToolTip = $warnings -join '  ·  '
    $ui.Banner.Visibility = if ($warnings.Count) { 'Visible' } else { 'Collapsed' }
    $ui.Primary.Content = Get-Usage $data.quota.primary '主窗口'
    $ui.Secondary.Content = Get-Usage $data.quota.secondary '次窗口'
    $ui.Hint.Text = if ($stale) { '显示上次记录' }
        elseif ($data.paused) { '继续监控，暂停自动提交' }
        elseif ($data.quota.allowed -eq $true) { '额度可用' }
        elseif ($data.quota.allowed -eq $false) { '等待额度恢复' }
        else { '等待额度确认' }
    $ui.Hint.ToolTip = "额度检查  $(Format-Moment $data.quota.checkedAt)"
    $ui.Scan.Text = if ($data.lastScanAt) {
        "已扫描 $($data.threadCount) 个会话   ·   $(Format-Moment $data.lastScanAt)"
    } else { '等待首次扫描' }

    $done = @($data.jobs | Where-Object { $_.status -in $terminal })
    $active = @($data.jobs | Where-Object { $_ -and $_.status -notin $terminal })
    $ui.Threads.Content = "选择会话  $([int]$data.threadCount)"
    $ui.Queue.Content = "续跑队列  $($active.Count)"
    $ui.History.Content = "历史记录  $($done.Count)"
    foreach ($tab in 'Threads','Queue','History') {
        $selected = $tab -eq $tabName
        $ui[$tab].Background = if ($selected) { '#DFEBFF' } else { 'Transparent' }
        $ui[$tab].BorderBrush = 'Transparent'
        $ui[$tab].Foreground = if ($selected) { $blue[0] } else { $gray[0] }
    }
    $picking = $tabName -eq 'Threads'
    $ui.Conversations.Visibility = $ui.PickBar.Visibility = if ($picking) { 'Visible' } else { 'Collapsed' }
    $ui.JobPane.Visibility = if ($picking) { 'Collapsed' } else { 'Visible' }
    if ($picking) { Set-Conversations; return }
    $history = $tabName -eq 'History'
    $items = if ($history) { $done } else { $active }
    $key = "$history|" + (ConvertTo-Json -InputObject $items -Compress -Depth 4)
    if ($key -ne $script:lastList) {
        $ui.Jobs.ItemsSource = @($items | Sort-Object { $_.updatedAt } -Descending | ForEach-Object { Get-Row $_ })
        $script:lastList = $key
    }
    $ui.Empty.Visibility = if ($items) { 'Collapsed' } else { 'Visible' }
    $ui.EmptyTitle.Text = if ($history) { '暂无历史记录' } else { '暂无待续跑任务' }
    $ui.EmptyTip.Text = if ($history) { '已完成、已取消和已接手的任务会显示在这里' }
        elseif ($stale) { '后台服务恢复后将重新检查队列' }
        else { '因额度耗尽而中断的会话会自动进入队列' }
}

if ($PreviewPath) {
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $data = @{
        online=$true; lastScanAt=$now; threadCount=5; owner='demo'
        threads=@(
            @{ title='修复行情数据接口'; project='TradingAgents'; status='waiting'; selected=$true; updatedAt=$now }
            @{ title='完善看板筛选与导出'; project='Dashboard'; status='completed'; selected=$true; canReserve=$true; updatedAt=$now-900 }
            @{ title='整理发布说明'; project='Codex'; status='review'; updatedAt=$now-1800 }
            @{ title='核对数据同步日志'; project='Sync'; status='completed'; updatedAt=$now-3600 }
            @{ title='移动端布局调整'; project='Website'; status='inProgress'; updatedAt=$now-4500 }
        )
        quota=@{
            allowed=$false; checkedAt=$now
            primary=@{ usedPercent=100; windowDurationMins=300; resetsAt=$now+3600 }
            secondary=@{ usedPercent=62; windowDurationMins=10080; resetsAt=$now+260000 }
        }
        jobs=@(
            @{ title='修复行情数据接口'; status='waiting'; detail='5 小时额度用尽'; dueAt=$now+3600; updatedAt=$now }
            @{ title='重构仪表盘的筛选组件'; status='waiting'; detail='等待额度恢复'; dueAt=$now+3600; updatedAt=$now-30 }
            @{ title='整理发布说明'; status='review'; detail='首次启动前中断，请先核对'; canQueue=$true; updatedAt=$now-100 }
            @{ title='更新安装脚本'; status='completed'; updatedAt=$now-1000 }
        )
    }
    Set-View
    $size = [Windows.Size]::new(800,690)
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
        $command = @{ action=$Action }
        if ($Id) { $command.id = $Id }
        $path = Join-Path $commands ("$([datetime]::UtcNow.Ticks)-$([guid]::NewGuid())")
        [IO.File]::WriteAllText("$path.tmp",($command | ConvertTo-Json -Compress))
        [IO.File]::Move("$path.tmp","$path.json")
        return $true
    } catch {
        [void][Windows.MessageBox]::Show("命令写入失败。$($_.Exception.Message)",$window.Title)
        return $false
    }
}

function Show-Panel {
    $window.Show()
    $window.WindowState = 'Normal'
    [void]$window.Activate()
}

function Send-Notice($Message) {
    $tray.ShowBalloonTip(6000,$window.Title,$Message,[Windows.Forms.ToolTipIcon]::Info)
}

function Sync-Dashboard {
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $script:fault = ''
    try {
        $script:data = Read-Dashboard
        $process = if ($data.pid) {
            Get-Process -Id $data.pid -ErrorAction SilentlyContinue | Where-Object ProcessName -eq 'node'
        }
        if (-not $process -and $worker -and -not $worker.HasExited) { $process = $worker }
        if (-not $process -and $now -ge $script:restartAt) {
            $script:restartAt = $now + 30
            $node = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin\node.exe'
            if (-not [IO.File]::Exists($node)) { $node = (Get-Command node.exe -ErrorAction Stop).Source }
            $entry = Join-Path $PSScriptRoot 'codex-quota-resumer.mjs'
            $argsList = '"{0}" --data-dir "{1}"' -f $entry,$DataDir.TrimEnd('\')
            $script:worker = Start-Process -FilePath $node -ArgumentList $argsList -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
            $process = $worker
        }
        $script:stale = -not $process -or $now - $data.updatedAt -gt 20
        if (-not $process) { $script:fault = '后台服务已退出，稍后自动重试。请检查 Node.js 和 Codex CLI。' }
        elseif (-not $data.updatedAt) { $script:fault = '等待后台服务启动…' }
        elseif ($stale) { $script:fault = '服务心跳已过期，当前显示上次记录。' }
    } catch {
        $script:stale = $true
        $script:fault = "服务连接失败。$($_.Exception.Message)"
    }

    if ($data -and -not $stale) {
        $next = @{}
        foreach ($job in $data.jobs) {
            $next[$job.id] = $job.status
            if ($previous -and $previous[$job.id] -ne $job.status -and $job.status -in 'completed','review','running') {
                Send-Notice "任务$($labels[$job.status])。点击查看续跑队列和历史记录。"
            }
        }
        $script:previous = $next
    }
    Set-View
    $tray.Text = "$($window.Title) · $($ui.Status.Text)"
}

# A second launch brings the existing panel to the front.
$showSignal = [Threading.EventWaitHandle]::new($false,'AutoReset','Local\CodexQuotaResumerV2.Show')
$created = $false
$mutex = [Threading.Mutex]::new($true,'Local\CodexQuotaResumerV2.Panel',[ref]$created)
if (-not $created) {
    if (-not $Hidden) { [void]$showSignal.Set() }
    $showSignal.Dispose()
    $mutex.Dispose()
    return
}

try {
    [void][IO.Directory]::CreateDirectory($commands)
    $window = [Windows.Window]::new()
    $window.Title = 'Codex 自动续跑'
    $window.Content = $panel
    $window.Width = 816
    $window.Height = [Math]::Min(738,[Windows.SystemParameters]::WorkArea.Height)
    $window.MinWidth = 700
    $window.MinHeight = 552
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
    $menu.Items.Add('退出自动续跑').Add_Click({
        if ($data.jobs.status -contains 'running' -or $data.jobs.status -contains 'submitting') {
            $choice = [Windows.MessageBox]::Show('仍有任务正在续跑。退出面板后，后台将等待当前续跑结束再退出。继续吗？',$window.Title,'YesNo','Warning')
            if ($choice -ne 'Yes') { return }
        }
        if ((-not $data.pid -and -not $worker) -or (Write-Command 'quit')) {
            $timer.Stop()
            [Windows.Threading.Dispatcher]::CurrentDispatcher.InvokeShutdown()
        }
    })
    $tray.ContextMenuStrip = $menu
    $tray.Visible = $true
    foreach ($name in 'Threads','Queue','History') {
        $ui[$name].Add_Click({ param($sender,$ev) $script:tabName = $sender.Name; Set-View })
    }
    $ui.Search.Add_TextChanged({ Set-Conversations })
    $ui.Picked.Add_Click({ Set-Conversations })
    $ui.Only.Add_Click({ [void](Write-Command 'only' @{owner=$data.owner}) })
    $ui.All.Add_Click({
        if ($data.all) { return }
        $answer = [Windows.MessageBox]::Show($window,'切换后，所有会话因额度中断时都可以自动续跑。确认切换？',$window.Title,'YesNo','Question')
        if ($answer -eq 'Yes') { [void](Write-Command 'all' @{owner=$data.owner}) }
        else { Set-View }
    })
    $ui.Pause.Add_Click({
        $action = if ($data.paused) { 'resume' } else { 'pause' }
        if (Write-Command $action) { $ui.Pause.IsEnabled = $false }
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
        if ($stale) { Send-Notice '后台服务尚未连接，请稍后重试。'; return }
        if ($button.Tag -in 'pick','reserve') {
            $target = @{ owner=$data.owner; threadId=$row.ThreadId; turnId=$row.TurnId }
            $action = if ($button.Tag -eq 'reserve') { 'reserve' } elseif ($button.IsChecked) { 'select' } else { 'deselect' }
            if ($action -eq 'reserve') {
                $answer = [Windows.MessageBox]::Show($window,"下次额度从耗尽恢复为可用时，向「$($row.Title)」发送一次「继续」。如果有新一轮对话，预约自动取消。确认预约？",$window.Title,'YesNo','Question')
                if ($answer -ne 'Yes') { return }
            }
            if (Write-Command $action $target) { $button.IsEnabled = $false }
            $script:lastThreads = $null
            return
        }
        if ($button.Tag -eq 'queue') {
            $choice = [Windows.MessageBox]::Show("确认在额度可用时自动继续「$($row.Title)」？",$window.Title,'YesNo','Question')
            if ($choice -ne 'Yes') { return }
        }
        if (Write-Command $button.Tag $row.Id) {
            $button.IsEnabled = $false
            $script:lastList = $null
        }
    }
    $ui.Jobs.AddHandler([Windows.Controls.Primitives.ButtonBase]::ClickEvent, $rowClick)
    $ui.Conversations.AddHandler([Windows.Controls.Primitives.ButtonBase]::ClickEvent, $rowClick)
    $timer = [Windows.Threading.DispatcherTimer]::new()
    $timer.Interval = [TimeSpan]::FromSeconds(2)
    $timer.Add_Tick({
        if ($showSignal.WaitOne(0)) { Show-Panel }
        Sync-Dashboard
    })
    Sync-Dashboard
    if (-not $Hidden) { Show-Panel }
    $timer.Start()
    [Windows.Threading.Dispatcher]::Run()
} finally {
    if ($timer) { $timer.Stop() }
    if ($tray) { $tray.Dispose() }
    if ($menu) { $menu.Dispose() }
    if ($iconBitmap) { $iconBitmap.Dispose() }
    $mutex.ReleaseMutex()
    $mutex.Dispose()
    $showSignal.Dispose()
}
