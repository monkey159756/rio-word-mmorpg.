# RIO WORD MMORPG – bộ mã nguồn online

## Đã tích hợp trong bản này
- Màn hình đăng ký/đăng nhập tài khoản riêng (username + password).
- Mỗi tài khoản lưu nhân vật riêng trên PostgreSQL; tự tải dữ liệu khi đăng nhập và tự lưu định kỳ.
- Máy chủ Socket.IO xác thực token, chia người chơi theo 42 bản đồ và phát vị trí/trạng thái nhân vật để người chơi nhìn thấy nhau.
- Giữ lại game HTML hiện tại: bản đồ, chiến đấu PvE, thú cưỡi, rèn, phụ bản và giao diện chợ đang có.

## Triển khai Render
1. Giải nén ZIP, đưa toàn bộ thư mục lên một GitHub repository riêng.
2. Trên Render tạo PostgreSQL database, sao chép Internal Database URL.
3. Tạo Web Service từ repository, Runtime Node, Build `npm install`, Start `npm start`.
4. Thêm biến môi trường `DATABASE_URL` = Internal Database URL.
5. Thêm `JWT_SECRET` là chuỗi ngẫu nhiên dài tối thiểu 32 ký tự (Render có thể Generate Value).
6. Deploy. Mở URL Render, tạo tài khoản và đăng nhập. Endpoint `/health` phải trả `{"ok":true}`.

Có thể dùng `render.yaml` làm Blueprint, nhưng vẫn phải gắn PostgreSQL và cấu hình `DATABASE_URL`.

## Chú ý quan trọng
- Dùng PostgreSQL để dữ liệu sống qua các lần deploy; không dùng ổ đĩa tạm của web service để lưu tài khoản.
- Đây là nền tảng MMORPG online giai đoạn đầu: tài khoản, lưu/tải nhân vật và hiển thị người chơi đồng thời đã có. Quái, sát thương, PK, vật phẩm và giao dịch chợ chưa được chuyển hoàn toàn sang logic máy chủ có thẩm quyền; hiện tại không được xem là chống gian lận hoặc sẵn sàng mở thương mại.
- Hệ thống chợ trong HTML cũ có sự kiện Socket.IO nhưng chưa được chuyển sang kho giao dịch PostgreSQL trong bản này. Không giao dịch vật phẩm/tiền thật cho đến khi hoàn thiện kiểm tra quyền sở hữu, trừ tiền và chuyển vật phẩm phía máy chủ theo transaction.
- Nếu đang có APK cũ, APK đó chưa tự động được nâng cấp; cần đóng gói lại từ HTML đã triển khai và cấu hình WebView dùng URL máy chủ.
