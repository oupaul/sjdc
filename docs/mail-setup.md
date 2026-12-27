# Email 通知設定（Microsoft 365）

沿用 M365 登入的應用程式與憑證。先完成「系統設定 → Microsoft 365 登入」。

**不要**在 Entra 的「API 權限」加 `Mail.Send`：那是整個租戶的權限，加了之後下面的單一信箱限制就失效。
改用 Exchange Online 的應用程式 RBAC 授權（需 Exchange 管理員）。

準備三個值：
- 應用程式（用戶端）ID：Entra「應用程式註冊」的概觀頁
- 物件 ID：Entra「**企業應用程式**」裡同名應用程式的物件 ID（不是應用程式註冊頁的那個）
- 寄件信箱：建議用專用的通知信箱

```powershell
Connect-ExchangeOnline
New-ServicePrincipal -AppId "<用戶端 ID>" -ObjectId "<企業應用程式的物件 ID>" -DisplayName "維護記錄系統"
New-ManagementScope -Name "SJDC-通知信箱" -RecipientRestrictionFilter "PrimarySmtpAddress -eq '<寄件信箱>'"
New-ManagementRoleAssignment -App "<企業應用程式的物件 ID>" -Role "Application Mail.Send" -CustomResourceScope "SJDC-通知信箱"
# InScope 應為 True
Test-ServicePrincipalAuthorization -Identity "<用戶端 ID>" -Resource "<寄件信箱>"
```

授權最長約 2 小時後生效。之後到「系統設定 → Email 通知」填寄件信箱，按「寄測試信給我」。

參考：https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac
