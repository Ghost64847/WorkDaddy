//go:build windows

// WorkDaddyJobHost：Windows 独立版总控的 Job Object 宿主。
//
// 用法: WorkDaddyJobHost.exe <程序> [参数...]
// 行为：把自身放进带 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE 的 Job，再启动目标进程；
// 目标（总控 manager）及其派生的全部子进程（4 个 daemon 引擎、浏览器窗口等）都
// 自动继承 Job 成员身份。本进程退出（自然结束或被强杀）→ Job 最后一个句柄关闭 →
// 内核结束 Job 内所有残留进程，杜绝总控崩溃后的孤儿引擎继续占用端口与 CDP。
// 退出码：目标正常退出时透传其退出码；启动失败返回 1；参数缺失返回 2。
package main

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"unsafe"
)

const (
	jobObjectExtendedLimitInformation = 9
	jobObjectLimitKillOnJobClose      = 0x00002000
	// JOBOBJECT_EXTENDED_LIMIT_INFORMATION 在 x64 上为 144 字节；
	// BasicLimitInformation.LimitFlags 位于偏移 16。
	jobExtendedLimitInfoSize    = 144
	jobLimitFlagsOffset         = 16
)

var (
	kernel32            = syscall.NewLazyDLL("kernel32.dll")
	procCreateJobObject = kernel32.NewProc("CreateJobObjectW")
	procSetInformation  = kernel32.NewProc("SetInformationJobObject")
	procAssignJob       = kernel32.NewProc("AssignProcessToJobObject")
)

func createKillOnCloseJob() (syscall.Handle, error) {
	job, _, err := procCreateJobObject.Call(0, 0)
	if job == 0 {
		return 0, fmt.Errorf("CreateJobObject 失败: %v", err)
	}
	var info [jobExtendedLimitInfoSize]byte
	*(*uint32)(unsafe.Pointer(&info[jobLimitFlagsOffset])) = jobObjectLimitKillOnJobClose
	ok, _, setErr := procSetInformation.Call(job, jobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info[0])), uintptr(len(info)))
	if ok == 0 {
		syscall.CloseHandle(syscall.Handle(job))
		return 0, fmt.Errorf("SetInformationJobObject 失败: %v", setErr)
	}
	return syscall.Handle(job), nil
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "用法: WorkDaddyJobHost.exe <程序> [参数...]")
		os.Exit(2)
	}
	job, err := createKillOnCloseJob()
	if err != nil {
		fmt.Fprintln(os.Stderr, "WorkDaddyJobHost:", err)
		os.Exit(1)
	}
	defer syscall.CloseHandle(job)
	self, _ := syscall.GetCurrentProcess()
	if ok, _, assignErr := procAssignJob.Call(uintptr(job), uintptr(self)); ok == 0 {
		fmt.Fprintln(os.Stderr, "WorkDaddyJobHost: AssignProcessToJobObject 失败:", assignErr)
		os.Exit(1)
	}
	cmd := exec.Command(os.Args[1], os.Args[2:]...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		if exitErr, isExit := err.(*exec.ExitError); isExit {
			os.Exit(exitErr.ExitCode())
		}
		fmt.Fprintln(os.Stderr, "WorkDaddyJobHost: 启动失败:", err)
		os.Exit(1)
	}
}
