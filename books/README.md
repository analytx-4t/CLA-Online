# CLA book PDFs

The citation view opens book PDFs from this folder (`/api/book-file/<name>`), not from S3.
The PDFs are not in git: copy the 8 `*_PRINT.pdf` files here on every new server.
Set `BOOKS_DIR` in `backend/.env` to use another folder.
